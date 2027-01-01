window.addEventListener('DOMContentLoaded', function() {
  // Firebase compat SDK (works with file:// and http://)
  const firebaseConfig = {
    apiKey: "AIzaSyBVvR9NMvUNQR9buleNoCwNEcP82VwD168",
    authDomain: "uni-portal-4f306.firebaseapp.com",
    databaseURL: "https://uni-portal-4f306-default-rtdb.firebaseio.com",
    projectId: "uni-portal-4f306",
    storageBucket: "uni-portal-4f306.firebasestorage.app",
    messagingSenderId: "479159209919",
    appId: "1:479159209919:web:506bbed0f90201d7645b0a",
    measurementId: "G-DVVD1GK3BY"
  };

  const app = firebase.initializeApp(firebaseConfig);
  const _db = firebase.firestore();
  const auth = firebase.auth();

  // ─────────────────────────────────────────────────────────────
  // FIRESTORE DATA ACCESS
  //
  // Firestore structure used by the migrated project:
  //
  //   academySavings (collection)
  //      └── 2026_April (document)
  //            ├── amount: 6750
  //            ├── month: "April"
  //            ├── note: "Bank"
  //            └── year: "2026"
  //
  // The old application uses RTDB-style paths such as:
  //   academySavings/2026_April
  //   users/STU001/name
  //   exams/STU001/2026-08-30_123456
  //
  // They are translated to:
  //   collection / document / field / nested-field
  //
  // So the code reads the REAL Firestore collections shown in the
  // Firebase Console, rather than using a fake "__rtdb__" collection.
  // ─────────────────────────────────────────────────────────────

  function cleanPath(path) {
    return String(path || '').replace(/^\/+|\/+$/g, '');
  }

  function splitPath(path) {
    const p = cleanPath(path);
    return p ? p.split('/').filter(Boolean) : [];
  }

  function makeRef(path='') {
    const r = { __isFsRef:true, path:cleanPath(path) };
    r.push = () => {
      const id = 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      return makeRef([r.path, id].filter(Boolean).join('/'));
    };
    return r;
  }

  function ref(db, path) {
    return makeRef(path || '');
  }

  function child(r, path) {
    const base = r && r.__isFsRef ? r.path : '';
    return makeRef([base, cleanPath(path)].filter(Boolean).join('/'));
  }

  // Firestore mapping:
  //   collection                 -> collection
  //   collection/document        -> document
  //   collection/document/field  -> field
  //   collection/document/a/b    -> nested field a.b
  function fsDocument(path) {
    const parts = splitPath(path);
    if(parts.length < 2) return null;
    return _db.collection(parts[0]).doc(parts[1]);
  }

  // Realtime Database keys can never contain '.', so any top-level field whose
  // name does contain one was created by the old nested-update bug (it wrote
  // literal "entry.field" fields). Hide those on read; repairCorruptedRecords()
  // merges them back into the real entries and deletes them for good.
  function dropCorruptedKeys(obj) {
    if(!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const clean = {};
    Object.keys(obj).forEach(k => { if(k.indexOf('.') === -1) clean[k] = obj[k]; });
    return clean;
  }

  // Path segments below the document level (collection/document/<these...>).
  // These stay an ARRAY and are never joined with '.', so the nested path is
  // written as real nested maps (and keys that contain a dot stay literal).
  // Joining with '.' and passing it to set({merge:true}) used to create
  // literal "key.field" top-level fields instead of updating the nested value.
  function fieldPartsFromParts(parts) {
    return parts.slice(2);
  }

  // ['a','b'] + v  ->  { a: { b: v } }
  function nestFromParts(fieldParts, val) {
    const out = {};
    let cur = out;
    fieldParts.forEach((p, i) => {
      if(i === fieldParts.length - 1) { cur[p] = val; }
      else { cur[p] = {}; cur = cur[p]; }
    });
    return out;
  }

  function deepMergeInto(target, src) {
    Object.keys(src).forEach(k => {
      const v = src[k];
      if(v && typeof v === 'object' && !Array.isArray(v) &&
         target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
        deepMergeInto(target[k], v);
      } else {
        target[k] = v;
      }
    });
  }

  // Writes values at nested field paths inside one document, replacing what was
  // at each path (RTDB set/update semantics). FieldPath takes segments
  // literally, so push-keys like "-OzRg..." need no escaping. If the document
  // doesn't exist yet, it is created from the equivalent nested object.
  async function writeFields(docRef, pairs) {
    const args = [];
    pairs.forEach(p => {
      args.push(new firebase.firestore.FieldPath(...p.parts), p.value);
    });
    try {
      await docRef.update(...args);
    } catch(err) {
      if(err && err.code === 'not-found') {
        const merged = {};
        pairs.forEach(p => deepMergeInto(merged, nestFromParts(p.parts, p.value)));
        await docRef.set(merged, { merge:true });
      } else {
        throw err;
      }
    }
  }

  function unwrapPrimitiveDocument(data) {
    if(
      data &&
      typeof data === 'object' &&
      Object.keys(data).length === 1 &&
      Object.prototype.hasOwnProperty.call(data, '__value')
    ) {
      return data.__value;
    }
    if(
      data &&
      typeof data === 'object' &&
      Object.keys(data).length === 1 &&
      Object.prototype.hasOwnProperty.call(data, 'value')
    ) {
      return data.value;
    }
    return data;
  }

  function makeSnapshot(exists, value, key) {
    return {
      exists: () => !!exists,
      val: () => value,
      key: key || null
    };
  }

  async function get(r) {
    const path = cleanPath(r.path);
    const parts = splitPath(path);

    if(!parts.length) {
      throw new Error('Reading the Firestore root directly is not supported.');
    }

    // collection: get all documents
    if(parts.length === 1) {
      const snap = await _db.collection(parts[0]).get();
      const value = {};

      snap.forEach(doc => {
        value[doc.id] = dropCorruptedKeys(doc.data() || {});
      });

      return makeSnapshot(!snap.empty, value, null);
    }

    const docRef = fsDocument(path);
    const docSnap = await docRef.get();

    // collection/document: return the complete document
    if(parts.length === 2) {
      if(!docSnap.exists) {
        return makeSnapshot(false, null, parts[1]);
      }

      return makeSnapshot(
        true,
        unwrapPrimitiveDocument(dropCorruptedKeys(docSnap.data() || {})),
        parts[1]
      );
    }

    // collection/document/field[/nestedField...]
    // Example: config/approvedIds/STU001
    // Example: exams/STU001/2026-08-30_123/date
    if(!docSnap.exists) {
      return makeSnapshot(false, null, parts[parts.length - 1]);
    }

    const data = docSnap.data() || {};
    // Read nested map safely without relying on Firestore's FieldPath parser.
    const fieldParts = fieldPartsFromParts(parts);
    let value = data;

    for(const part of fieldParts) {
      if(value === null || value === undefined ||
         typeof value !== 'object' ||
         !Object.prototype.hasOwnProperty.call(value, part)) {
        return makeSnapshot(false, null, parts[parts.length - 1]);
      }
      value = value[part];
    }

    return makeSnapshot(true, value, parts[parts.length - 1]);
  }

  async function set(r, val) {
    if(!auth.currentUser) throw new Error('AUTH_REQUIRED: Please log in again before saving data.');
    const path = cleanPath(r.path);
    const parts = splitPath(path);

    if(parts.length < 2) {
      throw new Error(`Cannot set a Firestore collection directly: ${path}`);
    }

    const docRef = fsDocument(path);

    // collection/document -> replace the document.
    if(parts.length === 2) {
      if(val !== null && typeof val === 'object' && !Array.isArray(val)) {
        await docRef.set(val);
      } else {
        // Firestore documents must contain fields. Primitive RTDB values
        // are kept under __value so get() still returns the original value.
        await docRef.set({ __value: val });
      }
      return;
    }

    // collection/document/field[/nestedField...]
    await writeFields(docRef, [{ parts: fieldPartsFromParts(parts), value: val }]);
  }

  async function remove(r) {
    if(!auth.currentUser) throw new Error('AUTH_REQUIRED: Please log in again before deleting data.');
    const path = cleanPath(r.path);
    const parts = splitPath(path);

    if(parts.length < 2) {
      throw new Error(`Cannot remove a Firestore collection root: ${path}`);
    }

    const docRef = fsDocument(path);

    // collection/document -> delete the whole document.
    if(parts.length === 2) {
      await docRef.delete();
      return;
    }

    // collection/document/field[/nestedField...]
    try {
      await docRef.update(
        new firebase.firestore.FieldPath(...fieldPartsFromParts(parts)),
        firebase.firestore.FieldValue.delete()
      );
    } catch(err) {
      // Removing something from a document that doesn't exist is a no-op (as in RTDB)
      if(!(err && err.code === 'not-found')) throw err;
    }
  }

  // RTDB-style update() compatibility.
  //
  // update(ref(db), {
  //   "/users/STU001/name": "John",
  //   "/users/STU001/email": "john@example.com"
  // })
  //
  // is converted to:
  // users/STU001.update({name:"John", email:"..."})
  //
  // Nested updates such as:
  // /exams/STU001/examKey/date
  // become a nested Firestore field update.
  async function update(r, values) {
    if(!auth.currentUser) throw new Error('AUTH_REQUIRED: Please log in again before updating data.');
    const entries = Object.entries(values || {});
    if(!entries.length) return;

    const base = cleanPath(r.path);
    const grouped = new Map();
    const fullDocumentWrites = [];

    for(const [rawKey, val] of entries) {
      const key = String(rawKey).replace(/^\/+/, '');
      const target = [base, key].filter(Boolean).join('/');
      const parts = splitPath(target);

      if(parts.length < 2) {
        throw new Error(`Invalid Firestore update path: ${target}`);
      }

      const docPath = parts.slice(0, 2).join('/');
      const docRef = fsDocument(docPath);

      // collection/document => replace/merge the whole document value
      if(parts.length === 2) {
        fullDocumentWrites.push({ ref:docRef, value:val });
        continue;
      }

      if(!grouped.has(docPath)) {
        grouped.set(docPath, { ref:docRef, pairs:[] });
      }

      grouped.get(docPath).pairs.push({ parts: fieldPartsFromParts(parts), value: val });
    }

    for(const item of fullDocumentWrites) {
      if(item.value !== null &&
         typeof item.value === 'object' &&
         !Array.isArray(item.value)) {
        await item.ref.set(item.value, { merge:true });
      } else {
        await item.ref.set({ __value:item.value });
      }
    }

    for(const item of grouped.values()) {
      await writeFields(item.ref, item.pairs);
    }
  }

  // Firestore instance used by the application.
  const db = _db;
  // ══════════════════ SECURITY HELPERS ══════════════════

  // SHA-256 hash (via built-in Web Crypto API, no library needed)
  async function sha256Hex(text) {
    const enc = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // Escapes text before it is inserted via innerHTML, to prevent stored XSS
  // from user-supplied fields (names, requested passwords, notes, etc.)
  function escapeHtml(str) {
    if(str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Displays a homework deadline nicely. New entries come from a date picker
  // (YYYY-MM-DD) and get formatted; older free-text deadlines display as-is.
  function formatDeadline(d) {
    if(!d) return '—';
    if(/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      const date = new Date(d + 'T00:00:00');
      return date.toLocaleDateString('en-BD', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    return escapeHtml(d);
  }

  // Extracts the file ID from common Google Drive URL formats and returns an
  // embeddable "/preview" URL. Returns null if the URL isn't a Drive file link
  // (e.g. Drive folder links, or non-Drive URLs), so those fall back to a new tab.
  function getGoogleDriveEmbedUrl(url) {
    if(!url) return null;
    let match = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
    if(!match) match = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if(!match) return null;
    return `https://drive.google.com/file/d/${match[1]}/preview`;
  }

  // Converts a Google Drive share link into a direct-viewable thumbnail URL
  // usable as an <img src>. Falls back to the URL as-is if it isn't a
  // recognizable Drive link. Requires Drive sharing set to "Anyone with the link".
  function getGoogleDriveImageUrl(url) {
    if(!url) return null;
    let match = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
    if(!match) match = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if(!match) return url;
    return `https://drive.google.com/thumbnail?id=${match[1]}&sz=w400`;
  }

  // Opens a note/PDF link inside the site via an embedded viewer when it's a
  // Google Drive file link; otherwise falls back to opening in a new tab.
  window.previewNote = (url, title) => {
    const embedUrl = getGoogleDriveEmbedUrl(url);
    if(!embedUrl) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    document.getElementById('note-preview-title').innerText = `📄 ${title || 'Preview'}`;
    document.getElementById('note-preview-iframe').src = embedUrl;
    document.getElementById('note-preview-external-link').href = url;
    document.getElementById('note-preview-modal').style.display = 'flex';
  };

  window.closeNotePreviewModal = () => {
    document.getElementById('note-preview-modal').style.display = 'none';
    document.getElementById('note-preview-iframe').src = ''; // stop playback/loading
  };

  // Basic client-side login throttling — slows down brute-force attempts.
  // Not a substitute for server-side rate limiting, but raises the bar.
  function loginRateLimitCheck(id) {
    const key = 'skillCircleLoginAttempts_' + id;
    const raw = localStorage.getItem(key);
    const data = raw ? JSON.parse(raw) : { count: 0, lockUntil: 0 };
    if(data.lockUntil && Date.now() < data.lockUntil) {
      const secsLeft = Math.ceil((data.lockUntil - Date.now()) / 1000);
      return { blocked: true, secsLeft };
    }
    return { blocked: false, data, key };
  }
  function loginRateLimitFail(key, data) {
    data.count = (data.count || 0) + 1;
    if(data.count >= 5) {
      data.lockUntil = Date.now() + 60 * 1000; // 60s lockout after 5 failed tries
      data.count = 0;
    }
    localStorage.setItem(key, JSON.stringify(data));
  }
  function loginRateLimitReset(key) {
    localStorage.removeItem(key);
  }

  let currentSession = null;
  let editingId = null;

  // ── Shared short-lived cache for the full 'users' node ──
  // Several features (dropdowns, student table, ID generator, financial summary)
  // each used to fetch the ENTIRE users list separately, causing 3-5x redundant
  // network round-trips on a single page load. This cache serves repeat reads
  // for a few seconds, and any add/edit/delete invalidates it immediately.
  let _usersCache = null;
  let _usersCacheAt = 0;
  let _usersFetchInFlight = null;
  const USERS_CACHE_TTL = 8000; // 8 seconds
  async function fetchUsersData(forceRefresh = false) {
    const fresh = _usersCache && (Date.now() - _usersCacheAt < USERS_CACHE_TTL);
    if(fresh && !forceRefresh) return _usersCache;
    if(_usersFetchInFlight && !forceRefresh) return _usersFetchInFlight; // dedupe concurrent calls
    _usersFetchInFlight = (async () => {
      const snapshot = await get(child(ref(db), 'users'));
      _usersCache = snapshot.exists() ? snapshot.val() : {};
      _usersCacheAt = Date.now();
      _usersFetchInFlight = null;
      return _usersCache;
    })();
    return _usersFetchInFlight;
  }
  function invalidateUsersCache() { _usersCache = null; }

  // ── Secure session restoration ─────────────────────────────────────
  // localStorage is only a UI hint. Access to the portal requires a real
  // Firebase Authentication session.
  const savedSession = localStorage.getItem('skillCircleSession');
  if(savedSession) {
    try { currentSession = JSON.parse(savedSession); }
    catch(_) { localStorage.removeItem('skillCircleSession'); currentSession = null; }
  }

  // The restore flags below are set from the auth callback, which fires AFTER the
  // main script has finished running — so whoever sets them must also apply them.
  function consumePendingRestore() {
    if(window.__pendingRestoreTab) {
      const tab = window.__pendingRestoreTab;
      window.__pendingRestoreTab = null;
      window.switchTab(tab);
    }
    if(window.__pendingPopulateDropdowns) {
      window.__pendingPopulateDropdowns = false;
      window.populateAllStudentDropdowns();
    }
  }

  auth.onAuthStateChanged((user) => {
    if(!user) {
      const hadSession = !!currentSession;
      // Never trust a saved client-side session without Firebase Auth.
      localStorage.removeItem('skillCircleSession');
      localStorage.removeItem('skillCircleLastTab');
      currentSession = null;
      // Only send the user back to the homepage if they were actually signed in.
      // (Signing out right after sign-up must not pop the homepage over the login form.)
      if(hadSession) {
        document.getElementById('portal-page').style.display = 'none';
        document.getElementById('login-page').style.display = 'none';
        document.getElementById('signup-page').style.display = 'none';
        document.getElementById('forgot-page').style.display = 'none';
        document.getElementById('home-page').style.display = 'block';
      }
      return;
    }

    if(!currentSession) return;

    document.getElementById('home-page').style.display = 'none';
    document.getElementById('login-page').style.display = 'none';
    document.getElementById('portal-page').style.display = 'block';
    if(currentSession.role === 'admin') {
      window.adminBackfillSecurity().then(() => window.adminRemovePasswordHashes()).then(() => window.adminMigrateGpaApprovals()).then(() => window.refreshPublicStats());
      document.getElementById('menu-admin').classList.remove('hidden');
      document.getElementById('menu-user').classList.add('hidden');
      document.getElementById('sidebar-logout-footer').style.display = '';
      window.__pendingPopulateDropdowns = true;
    } else {
      document.getElementById('menu-admin').classList.add('hidden');
      document.getElementById('menu-user').classList.remove('hidden');
      document.getElementById('sidebar-logout-footer').style.display = 'none';
    }
    const lastTab = localStorage.getItem('skillCircleLastTab');
    window.__pendingRestoreTab = lastTab || (currentSession.role === 'admin' ? 'admin-users' : 'dash');
    setTimeout(consumePendingRestore, 0);
  });

  const monthsList = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  window.toggleAuth = (page) => {
    document.getElementById('home-page').style.display = 'none';
    document.getElementById('login-page').style.display = 'none';
    document.getElementById('signup-page').style.display = 'none';
    document.getElementById('forgot-page').style.display = 'none';
    if(page === 'signup') { document.getElementById('signup-page').style.display = 'flex'; generateSignupId(); }
    else if(page === 'forgot') {
      document.getElementById('forgot-page').style.display = 'flex';
      document.getElementById('forgot-result').style.display = 'none';
      document.getElementById('forgot-id').value = '';
    }
    else document.getElementById('login-page').style.display = 'flex';
  };

  // ── Homepage ↔ Auth navigation ──
  window.showLoginFromHome = () => {
    document.getElementById('home-page').style.display = 'none';
    document.getElementById('login-page').style.display = 'flex';
  };
  window.showSignupFromHome = () => {
    document.getElementById('home-page').style.display = 'none';
    document.getElementById('signup-page').style.display = 'flex';
    document.getElementById('login-page').style.display = 'none';
    generateSignupId();
  };
  window.showHomePage = () => {
    document.getElementById('login-page').style.display = 'none';
    document.getElementById('signup-page').style.display = 'none';
    document.getElementById('forgot-page').style.display = 'none';
    const portal = document.getElementById('portal-page');
    if(portal) portal.style.display = 'none';
    document.getElementById('home-page').style.display = 'block';
    window.loadHomeStats();
    window.loadHomeNotices();
    window.loadHomeInstructor();
  };

  // ── Public homepage: real stats (no fabricated numbers) ──
  window.loadHomeStats = async () => {
    try {
      // Public stats doc (written by the admin, see refreshPublicStats) - no private collection is read here.
      const statsSnap = await get(child(ref(db), 'siteContent/stats'));
      if(!statsSnap.exists()) return;
      const st = statsSnap.val() || {};
      const studentCount = st.students || 0;
      const testCount = st.tests || 0;
      // Fill in order: [students, courses(fixed), tests] — appears in both the hero row and the about-section row
      const heroNums = document.querySelectorAll('#home-stats-row .home-stat-num');
      if(heroNums[0]) heroNums[0].innerText = studentCount;
      if(heroNums[2]) heroNums[2].innerText = testCount;
      const aboutNums = document.querySelectorAll('#home-about-stats .num');
      if(aboutNums[0]) aboutNums[0].innerText = studentCount;
      if(aboutNums[2]) aboutNums[2].innerText = testCount;
    } catch(e) { console.warn('loadHomeStats failed:', e); }
  };

  // ── Admin only: keeps the public homepage numbers (siteContent/stats) up to date ──
  let _statsRefreshed = false;
  window.refreshPublicStats = async () => {
    if(_statsRefreshed) return;
    _statsRefreshed = true;
    try {
      const [usersSnap, resultsSnap] = await Promise.all([
        get(child(ref(db), 'users')),
        get(child(ref(db), 'testResults'))
      ]);
      const users = usersSnap.exists() ? usersSnap.val() : {};
      const students = Object.values(users).filter(u => u.role !== 'admin').length;
      let tests = 0;
      if(resultsSnap.exists()) Object.values(resultsSnap.val()).forEach(e => { tests += Object.keys(e).length; });
      await set(ref(db, 'siteContent/stats'), { students, tests });
    } catch(e) { _statsRefreshed = false; console.warn('refreshPublicStats failed:', e); }
  };

  // ── Admin only, runs once: builds the small public lookup docs the secured rules rely on ──
  //   loginMap/{id}       student ID -> login email (needed before login)
  //   publicProfiles/{id} name + photo (for the dashboard ranking cards)
  //   idCounters/{20YY}   last serial used per batch (for signup ID generation)
  window.adminBackfillSecurity = async (force) => {
    if(!force && localStorage.getItem('scSecBackfillV2') === '1') return;
    try {
      const users = await fetchUsersData(true);
      const [mapSnap, profSnap] = await Promise.all([
        get(child(ref(db), 'loginMap')), get(child(ref(db), 'publicProfiles'))
      ]);
      const maps = mapSnap.exists() ? mapSnap.val() : {};
      const profs = profSnap.exists() ? profSnap.val() : {};
      const counters = {};
      const noAuthUid = [];
      for(const id of Object.keys(users)) {
        const u = users[id] || {};
        if(u.email && !maps[id]) await set(ref(db, `loginMap/${id}`), { email: u.email, authUid: u.authUid || '' });
        if(!u.authUid) noAuthUid.push(id);
        if(u.role !== 'admin' && (!profs[id] || profs[id].name !== u.name || (profs[id].profilePic || '') !== (u.profilePic || ''))) {
          await set(ref(db, `publicProfiles/${id}`), { name: u.name || id, profilePic: u.profilePic || '', authUid: u.authUid || '' });
        }
        if(/^\d{6}$/.test(id)) {
          const p = id.slice(0, 4), n = parseInt(id.slice(4), 10);
          if(!counters[p] || n > counters[p]) counters[p] = n;
        }
      }
      for(const p of Object.keys(counters)) await bumpIdCounter(p + String(counters[p]).padStart(2, '0'));
      localStorage.setItem('scSecBackfillV2', '1');
      console.log('Security backfill done. Users with no authUid (need a password reset/re-link):', noAuthUid);
    } catch(e) { console.warn('adminBackfillSecurity failed:', e); }
  };

  // Admin only, runs once: deletes every stored password hash (users.pass) and plain-text password
  // request (passRequests.requestedPass). Firebase Authentication is the only place passwords live.
  window.adminRemovePasswordHashes = async () => {
    if(localStorage.getItem('scPassHashesRemoved') === '1') return;
    try {
      const FV = firebase.firestore.FieldValue;
      let n = 0;
      const users = await _db.collection('users').get();
      for(const d of users.docs) {
        if('pass' in d.data()) { await d.ref.update({ pass: FV.delete() }); n++; }
      }
      const reqs = await _db.collection('passRequests').get();
      for(const d of reqs.docs) {
        if('requestedPass' in d.data()) await d.ref.update({ requestedPass: FV.delete() });
      }
      invalidateUsersCache();
      localStorage.setItem('scPassHashesRemoved', '1');
      console.log(`Password hashes removed from ${n} profile(s).`);
    } catch(e) { console.warn('adminRemovePasswordHashes failed:', e); }
  };

  // ── Heavy download libraries (html2canvas, jsPDF) are loaded only when someone actually downloads ──
  const _scriptLoads = {};
  function loadScriptOnce(src, isReady) {
    if(isReady()) return Promise.resolve(true);
    if(_scriptLoads[src]) return _scriptLoads[src];
    _scriptLoads[src] = new Promise(resolve => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = () => resolve(isReady());
      el.onerror = () => { delete _scriptLoads[src]; resolve(false); };
      document.head.appendChild(el);
    });
    return _scriptLoads[src];
  }
  function ensureHtml2Canvas() {
    return loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js',
      () => typeof html2canvas !== 'undefined');
  }
  async function ensurePdfTools() {
    if(!(await ensureHtml2Canvas())) return false;
    return loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
      () => typeof window.jspdf !== 'undefined');
  }

  // ── GPA approvals: kept in gpaApprovals/{studentId}, which only the admin can write.
  // A sheet counts as approved only if the stored fingerprint matches the sheet's current content,
  // so a student can neither approve their own sheet nor change an approved one.
  async function gpaFingerprint(sheet) {
    const stable = v => Array.isArray(v) ? v.map(stable)
      : (v && typeof v === 'object') ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])]))
      : v;
    const core = {
      examType: sheet.examType || '', subjects: sheet.subjects || [],
      overallGpa: sheet.overallGpa, overallGrade: sheet.overallGrade || '',
      failed: !!sheet.failed, savedAt: sheet.savedAt || ''
    };
    return sha256Hex(JSON.stringify(stable(core)));
  }

  async function applyGpaApprovals(sId, sheets) {
    let approvals = {};
    try {
      const a = await get(child(ref(db), `gpaApprovals/${sId}`));
      if(a.exists()) approvals = a.val() || {};
    } catch(e) { console.warn('gpaApprovals read failed:', e); }
    for(const sh of sheets) {
      sh.approved = !!approvals[sh.key] && approvals[sh.key] === await gpaFingerprint(sh);
    }
  }

  // Admin only, runs once: turns the old "approved: true" flags into admin-owned approvals
  window.adminMigrateGpaApprovals = async () => {
    if(localStorage.getItem('scGpaApprovalsMigrated') === '1') return;
    try {
      const all = await _db.collection('gpaCalculations').get();
      for(const d of all.docs) {
        const approvals = {};
        for(const [key, sh] of Object.entries(d.data() || {})) {
          if(sh && sh.approved === true && /^[A-Za-z0-9_-]+$/.test(key)) approvals[key] = await gpaFingerprint(sh);
        }
        if(Object.keys(approvals).length) await _db.collection('gpaApprovals').doc(d.id).set(approvals, { merge: true });
      }
      localStorage.setItem('scGpaApprovalsMigrated', '1');
      console.log('GPA approvals migrated.');
    } catch(e) { console.warn('adminMigrateGpaApprovals failed:', e); }
  };

  // Raises idCounters/{20YY} to at least this ID's serial (admin-created IDs keep the counter in sync)
  async function bumpIdCounter(id) {
    if(!/^\d{6}$/.test(id)) return;
    const prefix = id.slice(0, 4), serial = parseInt(id.slice(4), 10);
    const cRef = _db.collection('idCounters').doc(prefix);
    await _db.runTransaction(async tx => {
      const snap = await tx.get(cRef);
      const cur = snap.exists ? (snap.data().n || 0) : 0;
      if(serial > cur) tx.set(cRef, { n: serial });
    });
  }

  // Signup: reserves the next free serial for a batch (runs after the Auth account exists)
  async function claimNextStudentId(prefix) {
    const cRef = _db.collection('idCounters').doc(prefix);
    return _db.runTransaction(async tx => {
      const snap = await tx.get(cRef);
      const next = (snap.exists ? (snap.data().n || 0) : 0) + 1;
      if(next > 99) throw new Error(`Batch ${prefix} is full (99 students max).`);
      tx.set(cRef, { n: next });
      return prefix + String(next).padStart(2, '0');
    });
  }

  // ── Instructor profile card (homepage). The photo comes from a Google Drive link. ──
  const INSTRUCTOR_DEFAULTS = {
    name: 'Hridoy Dey', role: 'Founder & Instructor', academy: 'Skill Circle Academy',
    subjects: 'Physics · Chemistry · Mathematics · ICT', photoUrl: ''
  };

  function instructorInitials(name) {
    return (name || '').trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '👤';
  }

  // Shows the initials first and swaps the photo in once it has really loaded.
  // If the Drive file isn't shared publicly the image never loads and the initials stay.
  function paintInstructorPhoto(box, rawUrl, name) {
    if(!box) return;
    box.textContent = instructorInitials(name);
    const url = rawUrl ? getGoogleDriveImageUrl(rawUrl) : null;
    if(!url) return;
    const img = new Image();
    img.alt = name || 'Instructor';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => { box.textContent = ''; box.appendChild(img); };
    img.src = url.replace('sz=w400', 'sz=w600');
  }

  async function readInstructorProfile() {
    let data = {};
    try {
      const snap = await get(child(ref(db), 'siteContent/instructor'));
      if(snap.exists()) data = snap.val() || {};
    } catch(e) { console.warn('Instructor profile read failed:', e); }
    const d = { ...INSTRUCTOR_DEFAULTS };
    Object.keys(INSTRUCTOR_DEFAULTS).forEach(k => {
      if(typeof data[k] === 'string' && data[k].trim() !== '') d[k] = data[k].trim();
    });
    return d;
  }

  window.loadHomeInstructor = async () => {
    const d = await readInstructorProfile();
    const put = (id, v) => { const el = document.getElementById(id); if(el) el.textContent = v; };
    put('home-ins-name', d.name); put('home-ins-role', d.role);
    put('home-ins-academy', d.academy); put('home-ins-subjects', d.subjects);
    paintInstructorPhoto(document.getElementById('home-ins-photo'), d.photoUrl, d.name);
  };

  window.loadInstructorSettings = async () => {
    const d = await readInstructorProfile();
    const put = (id, v) => { const el = document.getElementById(id); if(el) el.value = v; };
    put('ins-name', d.name); put('ins-role', d.role);
    put('ins-academy', d.academy); put('ins-subjects', d.subjects);
    put('ins-photo-link', d.photoUrl);
    paintInstructorPhoto(document.getElementById('ins-photo-preview'), d.photoUrl, d.name);
  };

  window.saveInstructorProfile = async () => {
    const val = id => document.getElementById(id).value.trim();
    const profile = { name: val('ins-name'), role: val('ins-role'), academy: val('ins-academy'), subjects: val('ins-subjects'), photoUrl: val('ins-photo-link') };
    if(!profile.name) return alert("Please enter the instructor's name.");
    if(profile.photoUrl && !/^https?:\/\//i.test(profile.photoUrl)) return alert('Please paste a valid link that starts with https://');
    try {
      await set(ref(db, 'siteContent/instructor'), profile);
    } catch(e) {
      console.error('saveInstructorProfile failed:', e);
      return alert(`❌ Couldn't save: ${(e && e.message) || e}\n\nIf this says "permission denied", the Firestore rules need a rule for the "siteContent" collection.`);
    }
    alert('✅ Instructor profile saved! It now shows on the homepage.');
    loadInstructorSettings();
    window.loadHomeInstructor();
  };

  window.removeInstructorPhoto = async () => {
    if(!confirm('Remove the instructor photo?')) return;
    document.getElementById('ins-photo-link').value = '';
    await window.saveInstructorProfile();
  };

  // ── Public homepage: latest notices, published by admin ──
  window.loadHomeNotices = async () => {
    const list = document.getElementById('home-notices-list');
    if(!list) return;
    try {
      const snap = await get(child(ref(db), 'notices'));
      if(!snap.exists()) {
        list.innerHTML = `<div style="text-align:center; color:var(--text-muted); font-size:13.5px; padding:20px;">No notices published yet — check back soon!</div>`;
        return;
      }
      const notices = Object.values(snap.val())
        .sort((a, b) => new Date(b.postedAt) - new Date(a.postedAt))
        .slice(0, 5);
      list.innerHTML = notices.map(n => {
        const dateStr = n.postedAt ? new Date(n.postedAt).toLocaleDateString('en-BD', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
        return `
          <div class="home-notice-card">
            <div class="home-notice-pin">📌</div>
            <div>
              <div class="home-notice-title">${escapeHtml(n.title)}</div>
              <div class="home-notice-date">${dateStr}</div>
              ${n.body ? `<div class="home-notice-body">${escapeHtml(n.body)}</div>` : ''}
            </div>
          </div>`;
      }).join('');
    } catch(e) {
      list.innerHTML = `<div style="text-align:center; color:var(--text-muted); font-size:13.5px; padding:20px;">Couldn't load notices right now.</div>`;
    }
  };

  // ── Admin: publish a new notice (shows live on the public homepage) ──
  window.publishNotice = async () => {
    const title = document.getElementById('notice-title').value.trim();
    const body = document.getElementById('notice-body').value.trim();
    if(!title) return alert('Please enter a notice title!');

    const newRef = ref(db, 'notices').push();
    await set(newRef, { title, body, postedAt: new Date().toISOString() });
    document.getElementById('notice-title').value = '';
    document.getElementById('notice-body').value = '';
    alert('✅ Notice published! It will now appear on the homepage.');
    loadAdminNotices();
  };

  window.loadAdminNotices = async () => {
    const tbody = document.getElementById('admin-notices-table');
    if(!tbody) return;
    const snap = await get(child(ref(db), 'notices'));
    if(!snap.exists()) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted); padding:20px;">No notices published yet.</td></tr>`;
      return;
    }
    const notices = Object.entries(snap.val())
      .map(([key, n]) => ({ key, ...n }))
      .sort((a, b) => new Date(b.postedAt) - new Date(a.postedAt));
    tbody.innerHTML = notices.map(n => {
      const dateStr = n.postedAt ? new Date(n.postedAt).toLocaleDateString('en-BD', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
      return `
        <tr>
          <td style="font-weight:700;">${escapeHtml(n.title)}</td>
          <td style="font-size:13px; color:var(--text-dim);">${escapeHtml(n.body || '—')}</td>
          <td style="font-size:12px; color:var(--text-muted);">${dateStr}</td>
          <td><button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteEntry('notices/${n.key}', loadAdminNotices)">🗑️ Delete</button></td>
        </tr>`;
    }).join('');
  };

  // "h***@gmail.com" — tells the student which inbox to check without printing the whole address
  function maskEmail(email) {
    const [local, domain] = String(email).split('@');
    return domain ? `${local.charAt(0)}***@${domain}` : '';
  }

  let lastResetRequestAt = 0;

  // Forgot password: Firebase emails a reset link to the address on file.
  // (Replaces the old "request a password + wait for admin approval" flow, which
  //  stored the requested password in plain text and could not run signed-out.)
  window.handleForgotPassword = async () => {
    const id = document.getElementById('forgot-id').value.trim();
    const resultDiv = document.getElementById('forgot-result');
    const show = (ok, html) => {
      resultDiv.style.display = 'block';
      resultDiv.style.background = ok ? 'rgba(52,211,153,0.1)' : 'rgba(248,113,113,0.1)';
      resultDiv.style.border = ok ? '1px solid rgba(52,211,153,0.3)' : '1px solid rgba(248,113,113,0.3)';
      resultDiv.style.color = ok ? '#047857' : '#b91c1c';
      resultDiv.innerHTML = html;
    };

    if(!id) return alert("Please enter your Student ID!");
    if(!/^[\w-]+$/.test(id)) return show(false, '❌ No account found with this Student ID.');
    // Firebase throttles this too, but don't let the button be hammered
    const waitMs = 60000 - (Date.now() - lastResetRequestAt);
    if(waitMs > 0) return show(false, `⏳ Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting another email.`);

    // 1. Which email does this account sign in with?
    let email = null;
    let pend = '';
    try {
      const mapSnap = await get(child(ref(db), `loginMap/${id}`));
      if(mapSnap.exists()) {
        const mv = mapSnap.val() || {};
        email = mv.email || null;
        pend = String(mv.pendingEmail || '').trim();
      }
    } catch(err) {
      console.error('Reset: account lookup failed:', err);
      return show(false, "❌ Couldn't look up your account right now. Please try again, or contact the academy on WhatsApp.");
    }
    if(!email) return show(false, '❌ No account found with this Student ID.');

    // 2. Firebase sends the reset link (to the new email too, if a change is waiting for verification)
    const targets = [email];
    if(pend && pend.toLowerCase() !== email.toLowerCase()) targets.push(pend);
    let sentAny = false, lastErr = null;
    for(const t of targets) {
      try { await auth.sendPasswordResetEmail(t); sentAny = true; }
      catch(err) { console.error('Reset: sending the email failed:', err); lastErr = err; }
    }
    if(!sentAny) {
      const err = lastErr;
      if(err && err.code === 'auth/too-many-requests') return show(false, '⏳ Too many requests. Please wait a few minutes and try again.');
      if(err && err.code === 'auth/user-not-found') return show(false, "❌ This account isn't set up for email reset yet. Please contact the academy on WhatsApp.");
      return show(false, "❌ Couldn't send the email right now. Please try again, or contact the academy on WhatsApp.");
    }
    lastResetRequestAt = Date.now();
    show(true, `✅ Reset link sent to <b>${escapeHtml(maskEmail(email))}</b>${targets.length > 1 ? ' and <b>' + escapeHtml(maskEmail(pend)) + '</b>' : ''}<br><small style="color:var(--text-muted); display:block; margin-top:6px;">Open the email and follow the link to set a new password. Can't find it? Check your spam folder, or contact the academy on WhatsApp.</small>`);
    document.getElementById('forgot-id').value = '';
  };

  window.handleSignUp = async () => {
    try {
      const name   = document.getElementById('signup-name').value.trim();
      let id       = document.getElementById('signup-id').value.trim();   // preview only; the final ID is reserved after the Auth account exists
      const phone  = document.getElementById('signup-phone').value.trim();
      const email  = document.getElementById('signup-email').value.trim();
      const pass   = document.getElementById('signup-pass').value.trim();
      const level  = document.getElementById('signup-level').value;
      const group  = document.getElementById('signup-group').value;
      const secret = document.getElementById('signup-secret').value.trim();

      if(!name || !id || id === 'Generating...' || !phone || !email || !pass || !secret)
        return alert("Please fill all fields including the Secret Key!");
      if(!level) return alert("Please select your student level (SSC / HSC / University)!");
      if(!group) return alert("Please select your student group!");
      if(pass.length < 6) return alert("Password must be at least 6 characters!");

      // The Secret Key is no longer read by the browser; Firestore rules compare it on the server.

      // Create the real Firebase Authentication account FIRST.
      // This guarantees request.auth exists before we write the Firestore user document.
      let credential;
      try {
        credential = await auth.createUserWithEmailAndPassword(email, pass);
      } catch(e) {
        console.error('Auth signup failed:', e);
        if(e && e.code === 'auth/email-already-in-use')
          return alert("This email is already registered. Please use another email or log in.");
        return alert("Account creation failed: " + (e.message || e));
      }

      try {
        id = await claimNextStudentId(id.slice(0, 4));   // final, collision-free ID
        await set(ref(db, `users/${id}`), {
          name, email, phone, role: 'user', level, group, authUid: credential.user.uid, regKey: secret
        });
        // Public login directory contains ONLY the student ID -> Auth email mapping.
        // Passwords are never stored here.
        await set(ref(db, `loginMap/${id}`), { email, authUid: credential.user.uid });
        await set(ref(db, `publicProfiles/${id}`), { name, profilePic: '', authUid: credential.user.uid });
      } catch(e) {
        // Roll back the Auth account if the Firestore write fails.
        try { await credential.user.delete(); } catch(_) {}
        if(e && e.code === 'permission-denied') return alert("❌ Invalid Secret Key (or registration is disabled). Please get the correct key from your admin.");
        throw e;
      }

      invalidateUsersCache();
      await auth.signOut();
      alert(`✅ Account created successfully!\n\nYour Student ID is: ${id}\nPlease note it down - you need it to log in.`);
      window.toggleAuth('login');
      document.getElementById('login-id').value = id;
    } catch(fatalErr) {
      console.error('handleSignUp fatal error:', fatalErr);
      alert('⚠️ Registration failed:\n\n' + (fatalErr && fatalErr.message ? fatalErr.message : fatalErr));
    }
  };

  window.handleLogin = async () => {
    try {
      const id = document.getElementById('login-id').value.trim();
      const pass = document.getElementById('login-pass').value;
      if(!id || !pass) return alert('Fields cannot be empty!');

      const rl = loginRateLimitCheck(id);
      if(rl.blocked) return alert(`Too many failed attempts. Please try again in ${rl.secsLeft} seconds.`);

      // Secure login normally uses the public ID -> email directory.
      // For EXISTING accounts created before this migration, bootstrap the
      // directory once from the existing users/{id} profile. The old password
      // is verified first, then Firebase Authentication becomes the authority.
      let loginInfo = {};
      let mapSnap = await get(child(ref(db), `loginMap/${id}`));

      if(mapSnap.exists()) {
        loginInfo = mapSnap.val() || {};
      } else {
        // Every account has a loginMap entry; no entry means no such student ID.
        console.warn('Login failed for ID', id, '| there is no loginMap entry for this ID');
        if(rl.data && rl.key) loginRateLimitFail(rl.key, rl.data);
        return alert('Wrong ID or Password!');
      }

      const email = String(loginInfo.email || '').trim();
      if(!email) return alert('Account configuration is incomplete. Please contact the admin.');

      // The admin's sign-in lasts only until the browser is closed; students stay signed in.
      try {
        await auth.setPersistence(id.toLowerCase() === 'admin'
          ? firebase.auth.Auth.Persistence.SESSION
          : firebase.auth.Auth.Persistence.LOCAL);
      } catch(e) { console.warn('setPersistence skipped:', e); }

      let credential;
      let signedInWith = email;
      try {
        credential = await auth.signInWithEmailAndPassword(email, pass);
      } catch(authErr0) {
        let authErr = authErr0;
        // The student may have verified a new login email that is still listed as "pending"
        const pend = String(loginInfo.pendingEmail || '').trim();
        if(pend && pend.toLowerCase() !== email.toLowerCase()
           && ['auth/wrong-password', 'auth/invalid-credential', 'auth/user-not-found'].includes(authErr0.code)) {
          try { credential = await auth.signInWithEmailAndPassword(pend, pass); signedInWith = pend; }
          catch(e2) { authErr = authErr0; }
        }
        if(!credential) {
        console.warn('Login failed for ID', id, '| Firebase code:', authErr.code, '| tried email:', email, loginInfo.pendingEmail ? '(+ pending email)' : '');
        if(rl.data && rl.key) loginRateLimitFail(rl.key, rl.data);
        if(authErr.code === 'auth/wrong-password' || authErr.code === 'auth/invalid-credential')
          return alert('Wrong ID or Password!');
        if(authErr.code === 'auth/user-not-found')
          return alert('This account is not available in Firebase Authentication. Please use the same password that was used when the Firebase Auth account was created, or reset the account password.');
        throw authErr;
        }
      }

      // If this was an old account, create its ID -> email mapping now.
      // The write is authenticated because Firebase Auth has just succeeded.
      if(!mapSnap.exists()) {
        try { await set(ref(db, `loginMap/${id}`), { email, authUid: credential.user.uid }); }
        catch(e) { console.warn('loginMap bootstrap skipped:', e); }
      }

      // Only after Auth succeeds do we read the protected user profile.
      const snapshot = await get(child(ref(db), `users/${id}`));
      if(!snapshot.exists()) {
        await auth.signOut();
        return alert('User profile not found. Please contact the admin.');
      }

      const userData = snapshot.val() || {};
      // Older accounts have no authUid on their profile yet: link it now (rules allow this
      // only for the account whose sign-in email matches the profile email).
      if(!userData.authUid) {
        try {
          await update(ref(db), { [`/users/${id}/authUid`]: credential.user.uid });
          userData.authUid = credential.user.uid;
        } catch(e) { console.warn('authUid link failed:', e); }
        // optional directory copies (admin-only in rules; the next admin backfill fixes them)
        try { await set(ref(db, `loginMap/${id}`), { email, authUid: credential.user.uid }); } catch(_) {}
      }
      // Make sure the directory cannot point one ID at a different Auth account.
      if(userData.authUid && credential.user.uid !== userData.authUid) {
        await auth.signOut();
        return alert('Account security check failed. Please contact the admin.');
      }

      // Signed in with a verified new email: make it the official one everywhere.
      if(signedInWith.toLowerCase() !== email.toLowerCase()) {
        try { await set(ref(db, `loginMap/${id}`), { email: signedInWith, authUid: credential.user.uid }); }
        catch(e) { console.warn('loginMap email promotion skipped:', e); }
        try { await update(ref(db), { [`/users/${id}/email`]: signedInWith }); userData.email = signedInWith; }
        catch(e) { console.warn('profile email promotion skipped:', e); }
      }

      loginRateLimitReset(rl.key);
      currentSession = { ...userData, id, authUid: credential.user.uid };
      delete currentSession.pass;
      localStorage.setItem('skillCircleSession', JSON.stringify(currentSession));

      document.getElementById('login-page').style.display = 'none';
      document.getElementById('portal-page').style.display = 'block';

      if(currentSession.role === 'admin' || id === 'admin') {
        window.adminBackfillSecurity().then(() => window.adminRemovePasswordHashes()).then(() => window.adminMigrateGpaApprovals()).then(() => window.refreshPublicStats());
        document.getElementById('menu-admin').classList.remove('hidden');
        document.getElementById('menu-user').classList.add('hidden');
        document.getElementById('sidebar-logout-footer').style.display = '';
        window.populateAllStudentDropdowns();
        window.switchTab('admin-users');
      } else {
        document.getElementById('menu-admin').classList.add('hidden');
        document.getElementById('menu-user').classList.remove('hidden');
        document.getElementById('sidebar-logout-footer').style.display = 'none';
        window.switchTab('dash');
      }
    } catch(fatalErr) {
      console.error('handleLogin fatal error:', fatalErr);
      alert('⚠️ Login error:\n\n' + (fatalErr && fatalErr.message ? fatalErr.message : fatalErr) + '\n\nCode: ' + (fatalErr && fatalErr.code ? fatalErr.code : 'none'));
    }
  };

  window.switchTab = (tabId) => {
    document.querySelectorAll('.tab-content').forEach(t => t.classList.add('hidden'));
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    
    // A saved "last tab" can point at a page that has since been removed — fall back to home
    if(!document.getElementById('tab-' + tabId)) {
      tabId = (currentSession && currentSession.role === 'admin') ? 'admin-users' : 'dash';
    }
    document.getElementById('tab-' + tabId).classList.remove('hidden');
    if(document.getElementById('nav-' + tabId)) document.getElementById('nav-' + tabId).classList.add('active');
    localStorage.setItem('skillCircleLastTab', tabId);
    
    if(tabId === 'routine') loadStudentRoutine();
    if(tabId === 'admin-routine') {};
    if(tabId === 'exams') loadStudentExams();
    if(tabId === 'admin-exams') loadAllExamsPreview();
    if(tabId === 'syllabus') loadStudentSyllabus();
    if(tabId === 'testresults') loadStudentTestResults();
    if(tabId === 'leaderboard') loadLeaderboard();
    if(tabId === 'admin-users') renderUserTable();
    if(tabId === 'admin-passrequests') loadPassRequests();
    if(tabId === 'admin-secretkey') loadSecretKey();
    if(tabId === 'admin-summary') { loadFinancialSummary(); }
    if(tabId === 'admin-testresults') { loadSignatureUrlSetting(); }
    if(tabId === 'admin-notices') { loadAdminNotices(); loadAcademyLogoSetting(); loadInstructorSettings(); }
    if(tabId === 'profile') loadProfileData();
    if(tabId === 'dash') initUserDash();
    if(tabId === 'payment') loadStudentPayments();
    if(tabId === 'class-dates') loadStudentClassDates();
    if(tabId === 'homework') loadStudentHomeworks();
    if(tabId === 'notes') loadStudentNotes();
    if(tabId === 'admin-notes') loadAdminNotesPreview();
    if(tabId === 'gpa') { initGPACalculator(); loadMySavedGpaSheets(); }
  };

  async function loadStudentRoutine() {
    const tbody = document.getElementById('routine-table-body');
    const snapshot = await get(child(ref(db), `routine/${currentSession.id}`));
    if(snapshot.exists()) {
      const dayOrder = ["Saturday","Sunday","Monday","Tuesday","Wednesday","Thursday","Friday"];
      const entries = Object.values(snapshot.val());
      entries.sort((a, b) => dayOrder.indexOf(a.day) - dayOrder.indexOf(b.day));
      tbody.innerHTML = entries.map(r => `
        <tr>
          <td style="font-weight:600; color:var(--purple-text);">${r.day}</td>
          <td style="font-family:var(--mono); color:var(--cyan-text); font-size:13px;">${r.time}</td>
          <td style="font-weight:500;">${r.subject}</td>
        </tr>
      `).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted); padding:24px;">No routine assigned yet.</td></tr>`;
    }
  }

  // ── Download the logged-in student's own routine as an image (student-only feature) ──
  window.downloadMyRoutine = async () => {
    if(!currentSession || currentSession.role === 'admin') return; // safety: students only
    const tbody = document.getElementById('routine-table-body');
    if(!tbody || !tbody.querySelector('tr') || tbody.innerText.includes('No routine assigned')) {
      return alert('No routine assigned yet — nothing to download.');
    }
    if(!(await ensureHtml2Canvas())) return alert('Download tool failed to load. Please check your internet connection and try again.');

    const header = document.getElementById('routine-download-header');
    const line = document.getElementById('routine-download-studentline');
    line.innerText = `${currentSession.name} • ID: ${currentSession.id}`;
    header.style.display = 'block';

    const card = document.getElementById('routine-download-card');
    try {
      const canvas = await html2canvas(card, { backgroundColor: '#ffffff', scale: 2 });
      const link = document.createElement('a');
      link.download = `Class_Routine_${currentSession.id}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    } catch(e) {
      alert('Download failed. Please try again.');
    } finally {
      header.style.display = 'none';
    }
  };

  // ── Download the logged-in student's own syllabus progress as an image (student-only) ──
  window.downloadMySyllabus = async () => {
    if(!currentSession || currentSession.role === 'admin') return; // safety: students only
    const list = document.getElementById('student-syllabus-list');
    if(!list || !list.children.length || list.innerText.includes('No syllabus progress')) {
      return alert('No syllabus progress added yet — nothing to download.');
    }
    if(!(await ensureHtml2Canvas())) return alert('Download tool failed to load. Please check your internet connection and try again.');

    const header = document.getElementById('syllabus-download-header');
    const line = document.getElementById('syllabus-download-studentline');
    line.innerText = `${currentSession.name} • ID: ${currentSession.id} — Syllabus Progress`;
    header.style.display = 'block';

    const wrap = document.getElementById('syllabus-download-wrap');
    try {
      const canvas = await html2canvas(wrap, { backgroundColor: '#ffffff', scale: 2 });
      const link = document.createElement('a');
      link.download = `Syllabus_Progress_${currentSession.id}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    } catch(e) {
      alert('Download failed. Please try again.');
    } finally {
      header.style.display = 'none';
    }
  };


  async function loadStudentExams() {
    const tbody = document.getElementById('exams-table-body');
    const snapshot = await get(child(ref(db), `exams/${currentSession.id}`));
    if(snapshot.exists()) {
      const entries = Object.values(snapshot.val());
      entries.sort((a, b) => new Date(a.date) - new Date(b.date));
      tbody.innerHTML = entries.map(e => `
        <tr>
          <td style="font-family:var(--mono); color:var(--purple-text); font-weight:600;">${formatExamDate(e.date)}</td>
          <td style="font-weight:600; color:var(--accent);">${e.subject}</td>
          <td style="font-weight:500;">${e.topics || '—'}</td>
        </tr>
      `).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted); padding:24px;">No exams scheduled yet.</td></tr>`;
    }
  }

  function formatExamDate(dateStr) {
    if(!dateStr) return '—';
    const d = new Date(dateStr + 'T00:00:00');
    if(isNaN(d)) return dateStr;
    return d.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  // ═══════════════════════════════════════════════════
  //  SYLLABUS PROGRESS MODULE
  // ═══════════════════════════════════════════════════

  function syllabusProgressBar(completed, total, color) {
    const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
    return `
      <div style="display:flex; align-items:center; gap:10px; margin:8px 0 12px;">
        <div style="flex:1; height:10px; background:#eef0f6; border-radius:20px; overflow:hidden;">
          <div style="height:100%; width:${pct}%; background:${color}; border-radius:20px; transition:width 0.3s;"></div>
        </div>
        <div style="font-weight:800; font-size:13px; color:${color}; min-width:42px; text-align:right;">${pct}%</div>
      </div>`;
  }

  // ── Student view (read-only) ──
  window.loadStudentSyllabus = async () => {
    const container = document.getElementById('student-syllabus-list');
    if(!container || !currentSession) return;
    container.innerHTML = `<div class="card" style="text-align:center; color:var(--text-muted); padding:24px;">Loading...</div>`;
    const snap = await get(child(ref(db), `syllabus/${currentSession.id}`));
    if(!snap.exists()) {
      container.innerHTML = `<div class="card" style="text-align:center; color:var(--text-muted); padding:24px;">No syllabus progress has been added for you yet.</div>`;
      return;
    }
    const subjects = snap.val();

    // ── Overall combined progress across all subjects ──
    let overallTotal = 0, overallCompleted = 0;
    Object.values(subjects).forEach(subj => {
      overallTotal += parseInt(subj.totalChapters) || 0;
      overallCompleted += subj.chapters ? Object.keys(subj.chapters).length : 0;
    });
    const overallColor = overallCompleted >= overallTotal && overallTotal > 0 ? 'var(--green-text)' : 'var(--accent)';
    const overallCard = `
      <div class="card" style="background:linear-gradient(135deg,rgba(79,142,247,0.08),rgba(139,92,246,0.05)); border:1.5px solid rgba(79,142,247,0.2);">
        <div class="card-title" style="margin-bottom:2px;">Overall Progress (All Subjects)</div>
        <div style="font-size:12px; color:var(--text-muted); font-weight:600; margin-top:4px;">${overallCompleted} / ${overallTotal} chapters completed across ${Object.keys(subjects).length} subject(s)</div>
        ${syllabusProgressBar(overallCompleted, overallTotal, overallColor)}
      </div>`;

    container.innerHTML = overallCard + Object.entries(subjects).map(([key, subj]) => {
      const total = parseInt(subj.totalChapters) || 0;
      const chapters = subj.chapters ? Object.values(subj.chapters) : [];
      const completed = chapters.length;
      const color = completed >= total && total > 0 ? 'var(--green-text)' : 'var(--accent)';
      const chapterListHtml = chapters.length
        ? `<div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:6px;">${chapters.map(c => `<span style="font-size:12px; background:rgba(52,211,153,0.1); color:var(--green-text); padding:4px 10px; border-radius:20px; font-weight:600;">✅ ${escapeHtml(c.name)}</span>`).join('')}</div>`
        : `<div style="font-size:12px; color:var(--text-muted); margin-top:6px;">No chapters completed yet.</div>`;
      return `
        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div class="card-title" style="margin-bottom:0;">${escapeHtml(subj.name)}</div>
            <div style="font-size:12px; color:var(--text-muted); font-weight:600;">${completed} / ${total} chapters</div>
          </div>
          ${syllabusProgressBar(completed, total, color)}
          ${chapterListHtml}
        </div>`;
    }).join('');
  };

  // ── Admin: add a new subject with total chapter count ──
  window.addSyllabusSubject = async () => {
    const sId = document.getElementById('syl-student-id').value.trim();
    const name = document.getElementById('syl-subject-name').value.trim();
    const total = parseInt(document.getElementById('syl-total-chapters').value);
    if(!sId) return alert('Please select a student first!');
    if(!name) return alert('Please enter a subject name!');
    if(!total || total < 1) return alert('Please enter a valid total chapter count!');

    const newRef = ref(db, `syllabus/${sId}`).push();
    await set(newRef, { name, totalChapters: total });
    document.getElementById('syl-subject-name').value = '';
    document.getElementById('syl-total-chapters').value = '';
    loadSyllabusPreview();
  };

  // ── Admin: preview/manage all subjects for the selected student ──
  window.loadSyllabusPreview = async () => {
    const sId = document.getElementById('syl-student-id').value.trim();
    const container = document.getElementById('admin-syllabus-list');
    if(!container) return;
    if(!sId) { container.innerHTML = ''; return; }

    const snap = await get(child(ref(db), `syllabus/${sId}`));
    if(!snap.exists()) {
      container.innerHTML = `<div class="card" style="text-align:center; color:var(--text-muted); padding:20px;">No subjects added yet for this student.</div>`;
      return;
    }
    const subjects = snap.val();

    // ── Overall combined progress across all subjects ──
    let overallTotal = 0, overallCompleted = 0;
    Object.values(subjects).forEach(subj => {
      overallTotal += parseInt(subj.totalChapters) || 0;
      overallCompleted += subj.chapters ? Object.keys(subj.chapters).length : 0;
    });
    const overallColor = overallCompleted >= overallTotal && overallTotal > 0 ? 'var(--green-text)' : 'var(--accent)';
    const overallCard = `
      <div class="card" style="background:linear-gradient(135deg,rgba(79,142,247,0.08),rgba(139,92,246,0.05)); border:1.5px solid rgba(79,142,247,0.2);">
        <div class="card-title" style="margin-bottom:2px;">Overall Progress (All Subjects)</div>
        <div style="font-size:12px; color:var(--text-muted); font-weight:600; margin-top:4px;">${overallCompleted} / ${overallTotal} chapters completed across ${Object.keys(subjects).length} subject(s)</div>
        ${syllabusProgressBar(overallCompleted, overallTotal, overallColor)}
      </div>`;

    container.innerHTML = overallCard + Object.entries(subjects).map(([key, subj]) => {
      const total = parseInt(subj.totalChapters) || 0;
      const chapters = subj.chapters ? Object.entries(subj.chapters) : [];
      const completed = chapters.length;
      const color = completed >= total && total > 0 ? 'var(--green-text)' : 'var(--accent)';
      const chapterListHtml = chapters.length
        ? `<div style="display:flex; flex-wrap:wrap; gap:6px; margin:8px 0;">${chapters.map(([cKey, c]) => `
            <span style="font-size:12px; background:rgba(52,211,153,0.1); color:var(--green-text); padding:4px 6px 4px 10px; border-radius:20px; font-weight:600; display:inline-flex; align-items:center; gap:6px;">
              ✅ ${escapeHtml(c.name)}
              <button onclick="deleteSyllabusChapter('${sId}','${key}','${cKey}')" style="background:none; border:none; cursor:pointer; color:var(--red-text); font-weight:800; font-size:13px; padding:0 2px;">×</button>
            </span>`).join('')}</div>`
        : `<div style="font-size:12px; color:var(--text-muted); margin:8px 0;">No chapters completed yet.</div>`;
      return `
        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div class="card-title" style="margin-bottom:0;">${escapeHtml(subj.name)}</div>
            <div style="display:flex; gap:6px;">
              <button class="btn-sm syl-edit-btn" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);" data-sid="${escapeHtml(sId)}" data-key="${escapeHtml(key)}" data-name="${escapeHtml(subj.name)}" data-total="${total}">✏️ Edit</button>
              <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteSyllabusSubject('${sId}','${key}')">🗑️ Delete</button>
            </div>
          </div>
          <div style="font-size:12px; color:var(--text-muted); font-weight:600; margin-top:4px;">${completed} / ${total} chapters completed</div>
          ${syllabusProgressBar(completed, total, color)}
          ${chapterListHtml}
          <div style="display:flex; gap:8px; margin-top:10px;">
            <input type="text" id="syl-chapter-input-${key}" placeholder="e.g. Chapter 5: Thermodynamics" style="flex:1; padding:9px 12px; border:1.5px solid var(--border); border-radius:var(--radius-sm); font-size:13px; outline:none;">
            <button class="btn-sm" style="background:rgba(52,211,153,0.12);border-color:rgba(52,211,153,0.3);color:var(--green-text); white-space:nowrap;" onclick="addSyllabusChapter('${sId}','${key}')">+ Mark Complete</button>
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.syl-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        editSyllabusSubject(btn.dataset.sid, btn.dataset.key, btn.dataset.name, btn.dataset.total);
      });
    });
  };

  // ── Admin: mark a chapter as completed ──
  window.addSyllabusChapter = async (sId, subjectKey) => {
    const input = document.getElementById(`syl-chapter-input-${subjectKey}`);
    const name = input.value.trim();
    if(!name) return alert('Please enter the chapter name!');
    const newRef = ref(db, `syllabus/${sId}/${subjectKey}/chapters`).push();
    await set(newRef, { name, date: new Date().toISOString() });
    loadSyllabusPreview();
  };

  window.deleteSyllabusChapter = async (sId, subjectKey, chapterKey) => {
    if(!confirm('Remove this completed chapter?')) return;
    await remove(ref(db, `syllabus/${sId}/${subjectKey}/chapters/${chapterKey}`));
    loadSyllabusPreview();
  };

  window.deleteSyllabusSubject = async (sId, subjectKey) => {
    if(!confirm('Delete this entire subject and all its progress? This cannot be undone.')) return;
    await remove(ref(db, `syllabus/${sId}/${subjectKey}`));
    loadSyllabusPreview();
  };

  // ── Admin: edit a subject's name and/or total chapter count ──
  window.editSyllabusSubject = async (sId, subjectKey, currentName, currentTotal) => {
    const newName = prompt('Subject name:', currentName);
    if(newName === null) return; // cancelled
    if(!newName.trim()) return alert('Subject name cannot be empty!');

    const newTotalRaw = prompt('Total chapters in this subject:', currentTotal);
    if(newTotalRaw === null) return; // cancelled
    const newTotal = parseInt(newTotalRaw);
    if(!newTotal || newTotal < 1) return alert('Please enter a valid total chapter count!');

    await update(ref(db, `syllabus/${sId}/${subjectKey}`), { name: newName.trim(), totalChapters: newTotal });
    loadSyllabusPreview();
  };

  // ═══════════════════════════════════════════════════
  //  TEST RESULTS MODULE (marks-based, auto Test No, auto GPA)
  // ═══════════════════════════════════════════════════

  // Standard Bangladesh grading scale, derived from percentage
  function marksToGpaGrade(pct) {
    if(pct >= 80) return { gpa: 5.00, grade: 'A+' };
    if(pct >= 70) return { gpa: 4.00, grade: 'A'  };
    if(pct >= 60) return { gpa: 3.50, grade: 'A-' };
    if(pct >= 50) return { gpa: 3.00, grade: 'B'  };
    if(pct >= 40) return { gpa: 2.00, grade: 'C'  };
    if(pct >= 33) return { gpa: 1.00, grade: 'D'  };
    return { gpa: 0.00, grade: 'F' };
  }

  function overallGpaCard(entries, label) {
    const count = entries.length;
    const avgGpa = count ? (entries.reduce((sum, e) => sum + (parseFloat(e.gpa) || 0), 0) / count) : 0;
    const color = avgGpa >= 4 ? 'var(--green-text)' : avgGpa >= 2.5 ? 'var(--gold-text)' : 'var(--red-text)';
    return `
      <div class="card" style="background:linear-gradient(135deg,rgba(79,142,247,0.08),rgba(139,92,246,0.05)); border:1.5px solid rgba(79,142,247,0.2); text-align:center;">
        <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.5px;">${label}</div>
        <div style="font-size:40px; font-weight:800; color:${color}; font-family:var(--mono); margin:6px 0;">${avgGpa.toFixed(2)}</div>
        <div style="font-size:12px; color:var(--text-muted); font-weight:600;">Averaged across ${count} test${count === 1 ? '' : 's'} (all subjects combined)</div>
      </div>`;
  }

  // ── Admin: add a new test result (Test No auto-increments per subject) ──
  window.addTestResult = async () => {
    const sId = document.getElementById('tr-student-id').value.trim();
    const subject = document.getElementById('tr-subject').value.trim();
    const totalMarks = parseFloat(document.getElementById('tr-total-marks').value);
    const obtainedMarks = parseFloat(document.getElementById('tr-obtained-marks').value);

    if(!sId) return alert('Please select a student first!');
    if(!subject) return alert('Please enter a subject name!');
    if(!totalMarks || totalMarks <= 0) return alert('Please enter a valid total marks!');
    if(isNaN(obtainedMarks) || obtainedMarks < 0) return alert('Please enter valid marks obtained!');
    if(obtainedMarks > totalMarks) return alert('Marks obtained cannot be more than total marks!');

    const snap = await get(child(ref(db), `testResults/${sId}`));
    const existing = snap.exists() ? Object.values(snap.val()) : [];
    const testNo = existing.filter(e => (e.subject || '').trim().toLowerCase() === subject.toLowerCase()).length + 1;

    const pct = (obtainedMarks / totalMarks) * 100;
    const { gpa, grade } = marksToGpaGrade(pct);

    const newRef = ref(db, `testResults/${sId}`).push();
    await set(newRef, { subject, testNo, totalMarks, obtainedMarks, percentage: pct, gpa, grade });

    document.getElementById('tr-subject').value = '';
    document.getElementById('tr-total-marks').value = '';
    document.getElementById('tr-obtained-marks').value = '';
    alert(`✅ Saved: ${subject} — Test ${testNo} — ${grade} (GPA ${gpa.toFixed(2)})`);
    loadTestResultsPreview();
  };

  window.deleteTestResult = async (sId, key) => {
    if(!confirm('Delete this test result?')) return;
    await remove(ref(db, `testResults/${sId}/${key}`));
    loadTestResultsPreview();
  };

  window.openTestResultEditModal = (sId, key, subject, totalMarks, obtainedMarks) => {
    document.getElementById('etr-sid').value = sId;
    document.getElementById('etr-key').value = key;
    document.getElementById('etr-subject').value = subject;
    document.getElementById('etr-total-marks').value = totalMarks;
    document.getElementById('etr-obtained-marks').value = obtainedMarks;
    document.getElementById('edit-testresult-modal').style.display = 'flex';
  };

  window.closeTestResultEditModal = () => {
    document.getElementById('edit-testresult-modal').style.display = 'none';
  };

  // ── One-time repair for records damaged by the earlier nested-update bug ──
  // Edits to Test Results, GPA-sheet approvals, homework feedback and syllabus
  // used to be saved as literal "entry.field" fields instead of updating the
  // entry. This applies those values to the real entry (only if the entry still
  // exists — deleted entries are not resurrected) and removes the leftovers.
  window.repairCorruptedRecords = async () => {
    if(!confirm('Scan for records damaged by earlier edits (Test Results, GPA approvals, homework feedback, syllabus)?\n\nEdits that never applied will be applied now, and the broken leftover fields will be removed.')) return;
    const collections = ['testResults','gpaCalculations','syllabus','homeworks','exams','payments','classDates','routine','schedules'];
    const FieldPath = firebase.firestore.FieldPath;
    const FieldValue = firebase.firestore.FieldValue;
    const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    let applied = 0, discarded = 0, docsTouched = 0;
    try {
      for(const c of collections) {
        const snap = await _db.collection(c).get();
        for(const doc of snap.docs) {
          const data = doc.data() || {};
          const junkKeys = Object.keys(data).filter(k => k.indexOf('.') !== -1);
          if(!junkKeys.length) continue;
          for(const k of junkKeys) {
            const parts = k.split('.').filter(Boolean);
            const args = [];
            if(parts.length >= 2 && isObj(data[parts[0]])) {
              args.push(new FieldPath(...parts), data[k]);
              applied++;
            } else {
              discarded++;
            }
            args.push(new FieldPath(k), FieldValue.delete());
            await doc.ref.update(...args);
          }
          docsTouched++;
        }
      }
      invalidateUsersCache();
      alert(`✅ Repair finished.\n\nDocuments cleaned: ${docsTouched}\nEdits applied: ${applied}\nLeftovers discarded (entry no longer exists): ${discarded}`);
      if(typeof loadTestResultsPreview === 'function') loadTestResultsPreview();
    } catch(err) {
      console.error('repairCorruptedRecords failed:', err);
      alert(`❌ Repair stopped: ${err.message || err}`);
    }
  };

  window.saveTestResultEdit = async () => {
    const sId = document.getElementById('etr-sid').value;
    const key = document.getElementById('etr-key').value;
    const subject = document.getElementById('etr-subject').value.trim();
    const totalMarks = parseFloat(document.getElementById('etr-total-marks').value);
    const obtainedMarks = parseFloat(document.getElementById('etr-obtained-marks').value);

    if(!subject) return alert('Please enter a subject name!');
    if(!totalMarks || totalMarks <= 0) return alert('Please enter a valid total marks!');
    if(isNaN(obtainedMarks) || obtainedMarks < 0) return alert('Please enter valid marks obtained!');
    if(obtainedMarks > totalMarks) return alert('Marks obtained cannot be more than total marks!');

    const pct = (obtainedMarks / totalMarks) * 100;
    const { gpa, grade } = marksToGpaGrade(pct);

    await update(ref(db, `testResults/${sId}/${key}`), {
      subject, totalMarks, obtainedMarks, percentage: pct, gpa, grade
    });

    closeTestResultEditModal();
    loadTestResultsPreview();
  };

  // ═══════════════════════════════════════════════════
  //  ADMIN: APPROVE GPA SHEETS (student-saved GPA Calculator sheets)
  // ═══════════════════════════════════════════════════
  window.loadAdminGpaApprovals = async () => {
    const sId = document.getElementById('gpaappr-student-id').value.trim();
    const tbody = document.getElementById('admin-gpaappr-table');
    const label = document.getElementById('gpaappr-preview-id');
    const detailWrap = document.getElementById('admin-gpaappr-detail-wrap');
    if(detailWrap) detailWrap.style.display = 'none';
    if(!tbody) return;
    if(!sId) { tbody.innerHTML = ''; if(label) label.innerText = ''; return; }
    if(label) label.innerText = `for ID: ${sId}`;

    const snap = await get(child(ref(db), `gpaCalculations/${sId}`));
    if(!snap.exists()) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:20px;">No saved GPA sheets for this student.</td></tr>`;
      return;
    }
    const sheets = Object.entries(snap.val()).map(([key, s]) => ({ key, ...s }))
      .filter(s => /^[A-Za-z0-9_-]+$/.test(s.key))
      .sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));
    await applyGpaApprovals(sId, sheets);
    window._adminGpaSheetsCache = Object.fromEntries(sheets.map(s => [s.key, s]));

    tbody.innerHTML = sheets.map(s => {
      const dateStr = s.savedAt ? new Date(s.savedAt).toLocaleDateString('en-BD', { day:'numeric', month:'short', year:'numeric' }) : '—';
      const subjectNames = (s.subjects || []).map(sub => escapeHtml(sub.name)).join(', ');
      const grade = s.overallGrade || gpaValueToGrade(parseFloat(s.overallGpa) || 0);
      const gradeColor = grade === 'F' ? 'var(--red-text)' : 'var(--accent)';
      const actionCell = s.approved
        ? `<span style="font-size:11px; font-weight:700; color:var(--green-text);">🔒 Approved</span>`
        : `<button class="btn-sm" style="background:rgba(52,211,153,0.1);border-color:rgba(52,211,153,0.3);color:var(--green-text);" onclick="approveGpaSheet('${sId}','${s.key}')">✅ Approve</button>`;
      return `
        <tr>
          <td style="font-weight:700;">${escapeHtml(s.examType || 'General')}</td>
          <td style="font-size:12px; color:var(--text-muted);">${dateStr}</td>
          <td style="font-size:12px; color:var(--text-dim);">${subjectNames}</td>
          <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${parseFloat(s.overallGpa).toFixed(2)}</td>
          <td style="font-weight:700; color:${gradeColor};">${escapeHtml(grade)}</td>
          <td>${s.approved ? '<span style="font-size:11px; color:var(--green-text); font-weight:700;">✅ Approved</span>' : '<span style="font-size:11px; color:var(--gold-text); font-weight:700;">⏳ Pending</span>'}</td>
          <td style="display:flex; gap:5px; flex-wrap:wrap;">
            <button class="btn-sm" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);" onclick="viewAdminGpaSheet('${s.key}')">👁️ View</button>
            ${actionCell}
            <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteEntry('gpaCalculations/${sId}/${s.key}', loadAdminGpaApprovals)">🗑️</button>
          </td>
        </tr>`;
    }).join('');
  };

  // ── Admin: view a saved sheet's full subject-wise breakdown ──
  let _adminViewingKey = null;
  let _adminEditSubjects = null; // working array while in edit mode; null when not editing

  window.viewAdminGpaSheet = (key) => {
    _adminViewingKey = key;
    const s = (window._adminGpaSheetsCache || {})[key];
    if(!s) return;
    const wrap = document.getElementById('admin-gpaappr-detail-wrap');
    const grade = s.overallGrade || gpaValueToGrade(parseFloat(s.overallGpa) || 0);
    const gradeColor = grade === 'F' ? 'var(--red-text)' : 'var(--gold-text)';

    // Reset action buttons + title back to read-only mode (in case we're returning from Edit)
    document.getElementById('admin-gpaappr-detail-actions').innerHTML = `
      <button class="btn-sm" style="background:rgba(79,142,247,0.1); border-color:rgba(79,142,247,0.3); color:var(--accent);" onclick="editAdminGpaSheet()">✏️ Edit</button>
      <button class="btn-sm" style="background:rgba(52,211,153,0.1); border-color:rgba(52,211,153,0.3); color:var(--green-text);" onclick="downloadAdminGpaSheet()">📥 Download</button>
    `;
    document.getElementById('admin-gpaappr-detail-title').innerText = `📋 ${s.examType || 'General'} — Result Sheet Detail`;

    document.getElementById('admin-gpaappr-detail-summary').innerHTML = `
      <div style="display:flex; justify-content:center; align-items:baseline; gap:22px; flex-wrap:wrap;">
        <div>
          <div style="font-size:32px; font-weight:800; color:var(--gold-text); font-family:var(--mono);">${parseFloat(s.overallGpa).toFixed(2)}</div>
          <div style="font-size:11px; color:var(--text-muted); font-weight:600;">GPA</div>
        </div>
        <div>
          <div style="font-size:32px; font-weight:800; color:${gradeColor}; font-family:var(--mono);">${escapeHtml(grade)}</div>
          <div style="font-size:11px; color:var(--text-muted); font-weight:600;">GRADE</div>
        </div>
      </div>`;

    document.getElementById('admin-gpaappr-detail-table').innerHTML = (s.subjects || []).map(sub => `
      <tr${sub.grade === 'F' ? ' style="background:rgba(248,113,113,0.06);"' : ''}>
        <td style="font-weight:700;">${escapeHtml(sub.name)}${sub.isOptional ? ' <span style="color:var(--purple-text); font-size:10px;">(OPTIONAL, +' + (sub.bonus || 0).toFixed(2) + ')</span>' : ''}${sub.hasPapers ? ' <span style="color:var(--accent); font-size:10px;">(1st+2nd Paper)</span>' : ''}</td>
        <td style="font-family:var(--mono);">${parseFloat(sub.marks).toFixed(2)}${sub.hasPapers ? ' / 200' : ''}<br>${marksBreakdownLine(sub)}</td>
        <td style="font-weight:700; color:${sub.grade === 'F' ? 'var(--red-text)' : 'var(--accent)'};">${escapeHtml(sub.grade)}</td>
        <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${parseFloat(sub.point).toFixed(2)}</td>
      </tr>
    `).join('');

    wrap.style.display = 'block';
    wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  // ── Admin: switch the detail view into an editable form ──
  window.editAdminGpaSheet = () => {
    const s = (window._adminGpaSheetsCache || {})[_adminViewingKey];
    if(!s) return;

    document.getElementById('admin-gpaappr-detail-actions').innerHTML = `
      <button class="btn-sm" style="background:rgba(52,211,153,0.1); border-color:rgba(52,211,153,0.3); color:var(--green-text);" onclick="saveAdminGpaEdit()">💾 Save Changes</button>
      <button class="btn-sm" style="background:rgba(248,113,113,0.1); border-color:rgba(248,113,113,0.3); color:var(--red-text);" onclick="cancelAdminGpaEdit()">✖️ Cancel</button>
    `;
    document.getElementById('admin-gpaappr-detail-title').innerHTML = `✏️ Editing — <input type="text" id="admin-edit-examtype" value="${escapeHtml(s.examType || '')}" placeholder="Exam Type" style="font-size:13px; padding:5px 8px; border:1px solid var(--border); border-radius:6px; width:150px;">`;
    document.getElementById('admin-gpaappr-detail-summary').innerHTML = `<div style="font-size:12px; color:var(--text-muted);">Grade and GPA will be recalculated automatically when you save.</div>`;

    _adminEditSubjects = JSON.parse(JSON.stringify(s.subjects || []));
    renderAdminEditTable();
  };

  function renderAdminEditTable() {
    const tbody = document.getElementById('admin-gpaappr-detail-table');
    const rowsHtml = _adminEditSubjects.map((sub, i) => `
      <div style="border:1px solid var(--border); border-radius:var(--radius-sm); padding:12px; margin-bottom:10px; background:#fbfbfd;">
        <div style="display:flex; justify-content:space-between; gap:10px; margin-bottom:8px;">
          <input type="text" class="ae-name" data-i="${i}" value="${escapeHtml(sub.name || '')}" placeholder="Subject name" style="flex:1; padding:8px; border:1px solid var(--border); border-radius:6px; font-size:13px;">
          <button onclick="removeAdminEditSubject(${i})" style="padding:8px 10px; background:rgba(248,113,113,0.1); border:1px solid rgba(248,113,113,0.3); color:var(--red-text); border-radius:6px; cursor:pointer;">✕</button>
        </div>
        <div style="display:flex; gap:14px; margin-bottom:8px; font-size:12px; color:var(--text-dim);">
          <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" class="ae-optional" data-i="${i}" ${sub.isOptional ? 'checked' : ''}> Optional</label>
          <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" class="ae-haspapers" data-i="${i}" onchange="toggleAdminEditPapers(${i})" ${sub.hasPapers ? 'checked' : ''}> Has 1st &amp; 2nd Paper</label>
        </div>
        ${sub.hasPapers ? '<div style="font-size:10px; font-weight:700; color:var(--accent); margin-bottom:4px;">1st Paper</div>' : ''}
        <div style="display:grid; grid-template-columns:repeat(3,1fr); gap:6px;">
          <input type="number" class="ae-mcq-p1" data-i="${i}" value="${escapeHtml(sub.hasPapers ? (sub.paper1?.mcq ?? '') : (sub.mcq ?? ''))}" placeholder="MCQ" style="padding:6px; text-align:center; border:1px solid var(--border); border-radius:6px;">
          <input type="number" class="ae-cq-p1" data-i="${i}" value="${escapeHtml(sub.hasPapers ? (sub.paper1?.cq ?? '') : (sub.cq ?? ''))}" placeholder="CQ" style="padding:6px; text-align:center; border:1px solid var(--border); border-radius:6px;">
          <input type="number" class="ae-prac-p1" data-i="${i}" value="${escapeHtml(sub.hasPapers ? (sub.paper1?.practical ?? '') : (sub.practical ?? ''))}" placeholder="Prac" style="padding:6px; text-align:center; border:1px solid var(--border); border-radius:6px;">
        </div>
        <div class="ae-paper2-wrap-${i}" style="${sub.hasPapers ? '' : 'display:none;'} margin-top:8px; padding-top:8px; border-top:1px dashed var(--border);">
          <div style="font-size:10px; font-weight:700; color:var(--accent); margin-bottom:4px;">2nd Paper</div>
          <div style="display:grid; grid-template-columns:repeat(3,1fr); gap:6px;">
            <input type="number" class="ae-mcq-p2" data-i="${i}" value="${escapeHtml(sub.paper2?.mcq ?? '')}" placeholder="MCQ" style="padding:6px; text-align:center; border:1px solid var(--border); border-radius:6px;">
            <input type="number" class="ae-cq-p2" data-i="${i}" value="${escapeHtml(sub.paper2?.cq ?? '')}" placeholder="CQ" style="padding:6px; text-align:center; border:1px solid var(--border); border-radius:6px;">
            <input type="number" class="ae-prac-p2" data-i="${i}" value="${escapeHtml(sub.paper2?.practical ?? '')}" placeholder="Prac" style="padding:6px; text-align:center; border:1px solid var(--border); border-radius:6px;">
          </div>
        </div>
      </div>
    `).join('');

    tbody.innerHTML = `<tr><td colspan="4" style="padding:0; border:none;">
      ${rowsHtml}
      <div style="display:flex; gap:8px; margin-top:6px;">
        <button class="btn-sm" style="background:rgba(52,211,153,0.1); border-color:rgba(52,211,153,0.3); color:var(--green-text);" onclick="addAdminEditSubject(false)">➕ Add Subject</button>
        <button class="btn-sm" style="background:rgba(167,139,250,0.1); border-color:rgba(167,139,250,0.3); color:var(--purple-text);" onclick="addAdminEditSubject(true)">➕ Add Optional</button>
      </div>
    </td></tr>`;
  }

  window.toggleAdminEditPapers = (i) => {
    const wrap = document.querySelector(`.ae-paper2-wrap-${i}`);
    const checkbox = document.querySelector(`.ae-haspapers[data-i="${i}"]`);
    if(wrap && checkbox) wrap.style.display = checkbox.checked ? 'block' : 'none';
  };

  // Reads all current input values from the edit form back into _adminEditSubjects,
  // so in-progress edits aren't lost when a row is added or removed (which re-renders).
  function syncAdminEditSubjectsFromDom() {
    const tbody = document.getElementById('admin-gpaappr-detail-table');
    _adminEditSubjects.forEach((sub, i) => {
      const nameEl = tbody.querySelector(`.ae-name[data-i="${i}"]`);
      if(!nameEl) return;
      sub.name = nameEl.value.trim();
      sub.isOptional = tbody.querySelector(`.ae-optional[data-i="${i}"]`).checked;
      const hasPapers = tbody.querySelector(`.ae-haspapers[data-i="${i}"]`).checked;
      sub.hasPapers = hasPapers;
      const mcqP1v = tbody.querySelector(`.ae-mcq-p1[data-i="${i}"]`).value.trim();
      const cqP1v = tbody.querySelector(`.ae-cq-p1[data-i="${i}"]`).value.trim();
      const pracP1v = tbody.querySelector(`.ae-prac-p1[data-i="${i}"]`).value.trim();
      if(hasPapers) {
        sub.paper1 = { mcq: parseFloat(mcqP1v)||0, cq: parseFloat(cqP1v)||0, practical: parseFloat(pracP1v)||0, hasMcq: mcqP1v!=='', hasPractical: pracP1v!=='' };
        const mcqP2v = tbody.querySelector(`.ae-mcq-p2[data-i="${i}"]`).value.trim();
        const cqP2v = tbody.querySelector(`.ae-cq-p2[data-i="${i}"]`).value.trim();
        const pracP2v = tbody.querySelector(`.ae-prac-p2[data-i="${i}"]`).value.trim();
        sub.paper2 = { mcq: parseFloat(mcqP2v)||0, cq: parseFloat(cqP2v)||0, practical: parseFloat(pracP2v)||0, hasMcq: mcqP2v!=='', hasPractical: pracP2v!=='' };
      } else {
        sub.mcq = parseFloat(mcqP1v) || 0;
        sub.cq = parseFloat(cqP1v) || 0;
        sub.practical = parseFloat(pracP1v) || 0;
        sub._hasMcq = mcqP1v !== '';
        sub._hasPractical = pracP1v !== '';
      }
    });
  }

  window.addAdminEditSubject = (isOptional) => {
    syncAdminEditSubjectsFromDom();
    _adminEditSubjects.push({ name: '', isOptional, hasPapers: false, mcq: 0, cq: 0, practical: 0 });
    renderAdminEditTable();
  };

  window.removeAdminEditSubject = (i) => {
    syncAdminEditSubjectsFromDom();
    _adminEditSubjects.splice(i, 1);
    renderAdminEditTable();
  };

  window.cancelAdminGpaEdit = () => {
    _adminEditSubjects = null;
    viewAdminGpaSheet(_adminViewingKey);
  };

  window.saveAdminGpaEdit = async () => {
    syncAdminEditSubjectsFromDom();
    const examType = document.getElementById('admin-edit-examtype').value.trim();
    const sId = document.getElementById('gpaappr-student-id').value.trim();

    if(_adminEditSubjects.length === 0) return alert('Add at least one subject!');

    let total = 0, mandatoryCount = 0, hasFailedMandatory = false;
    const finalSubjects = [];

    for(const sub of _adminEditSubjects) {
      const name = sub.name.trim() || 'Subject';
      let marks, maxTotal, componentFailed, mcq, cq, practical, paper1 = null, paper2 = null;

      if(sub.hasPapers) {
        const p1 = sub.paper1 || { mcq:0, cq:0, practical:0, hasMcq:false, hasPractical:false };
        const p2 = sub.paper2 || { mcq:0, cq:0, practical:0, hasMcq:false, hasPractical:false };
        marks = (p1.mcq+p1.cq+p1.practical) + (p2.mcq+p2.cq+p2.practical);
        maxTotal = 200;
        mcq = p1.mcq + p2.mcq; cq = p1.cq + p2.cq; practical = p1.practical + p2.practical;
        const combinedHasPractical = p1.hasPractical || p2.hasPractical;
        const combinedHasMcq = p1.hasMcq || p2.hasMcq;
        componentFailed = checkComponentFail(mcq, cq, combinedHasPractical, combinedHasMcq);
        paper1 = p1; paper2 = p2;
      } else {
        mcq = sub.mcq || 0; cq = sub.cq || 0; practical = sub.practical || 0;
        marks = mcq + cq + practical; maxTotal = 100;
        componentFailed = checkComponentFail(mcq, cq, !!sub._hasPractical, !!sub._hasMcq);
      }

      if(marks < 0 || marks > maxTotal) { alert(`Total marks (${marks}) invalid for "${name}" — must be 0–${maxTotal}`); return; }

      const percentage = (marks / maxTotal) * 100;
      let { gpa, grade } = marksToGpaGrade(percentage);
      if(componentFailed) { gpa = 0; grade = 'F'; }

      const subjectData = { name, marks, maxTotal, mcq, cq, practical, hasPapers: !!sub.hasPapers, paper1, paper2, grade, point: gpa, componentFailed, isOptional: !!sub.isOptional };

      if(sub.isOptional) {
        const bonus = Math.max(0, gpa - 2);
        total += bonus;
        finalSubjects.push({ ...subjectData, bonus });
      } else {
        total += gpa;
        mandatoryCount++;
        finalSubjects.push(subjectData);
        if(grade === 'F') hasFailedMandatory = true;
      }
    }

    let overallGpa = mandatoryCount > 0 ? Math.min(5, total / mandatoryCount) : 0;
    let overallGrade = gpaValueToGrade(overallGpa);
    if(hasFailedMandatory) { overallGpa = 0; overallGrade = 'F'; }

    const wasApproved = !!((window._adminGpaSheetsCache || {})[_adminViewingKey] || {}).approved;
    await update(ref(db, `gpaCalculations/${sId}/${_adminViewingKey}`), {
      examType: examType || 'General',
      subjects: finalSubjects,
      overallGpa, overallGrade, failed: hasFailedMandatory
    });
    if(wasApproved) {   // the admin's own edit keeps an already-approved sheet approved
      const after = await get(child(ref(db), `gpaCalculations/${sId}`));
      const edited = after.exists() ? (after.val() || {})[_adminViewingKey] : null;
      if(edited) await update(ref(db), { [`/gpaApprovals/${sId}/${_adminViewingKey}`]: await gpaFingerprint(edited) });
    }

    _adminEditSubjects = null;
    alert('✅ Changes saved!');
    await loadAdminGpaApprovals();
    viewAdminGpaSheet(_adminViewingKey);
  };

  // ── Admin: download the currently-viewed sheet as an image ──
  window.downloadAdminGpaSheet = async () => {
    const s = (window._adminGpaSheetsCache || {})[_adminViewingKey];
    if(!s) return;
    if(!(await ensureHtml2Canvas())) return alert('Download tool failed to load. Please check your internet connection and try again.');

    const sId = document.getElementById('gpaappr-student-id').value.trim();
    const nameDisplay = (document.getElementById('gpaappr-name-display').innerText || '').trim();
    const header = document.getElementById('admin-gpaappr-download-header');
    const line = document.getElementById('admin-gpaappr-download-studentline');
    line.innerText = `${nameDisplay ? nameDisplay + ' • ' : ''}ID: ${sId} — GPA Calculation${s.examType ? ' (' + s.examType + ')' : ''}`;
    header.style.display = 'block';

    const actionsEl = document.getElementById('admin-gpaappr-detail-actions');
    actionsEl.style.display = 'none';

    const wrap = document.getElementById('admin-gpaappr-detail-wrap');
    try {
      const canvas = await html2canvas(wrap, { backgroundColor: '#ffffff', scale: 2 });
      const link = document.createElement('a');
      link.download = `GPA_Result_${sId}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    } catch(e) {
      alert('Download failed. Please try again.');
    } finally {
      header.style.display = 'none';
      actionsEl.style.display = 'flex';
    }
  };

  window.approveGpaSheet = async (sId, key) => {
    if(!confirm('Approve this GPA sheet? Once approved, the student will no longer be able to edit or delete it.')) return;
    const all = await get(child(ref(db), `gpaCalculations/${sId}`));
    const sheet = all.exists() ? (all.val() || {})[key] : null;
    if(!sheet) return alert('Sheet not found.');
    await update(ref(db), { [`/gpaApprovals/${sId}/${key}`]: await gpaFingerprint(sheet) });
    loadAdminGpaApprovals();
  };

  // ── Admin preview: overall GPA + full table for the selected student ──
  window.saveSignatureUrl = async () => {
    const fileInput = document.getElementById('tr-signature-file');
    const file = fileInput && fileInput.files[0];
    if(!file) return alert('Please choose a signature image file first!');
    if(file.size > 500 * 1024) return alert('File is too large! Max size is 500 KB.');

    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('File read failed'));
      r.readAsDataURL(file);
    });

    await set(ref(db, 'config/signatureImageUrl'), dataUrl);
    fileInput.value = '';
    alert('✅ Signature saved! It will now appear on every downloaded Test Result PDF.');
    loadSignatureUrlSetting();
  };

  window.removeSignature = async () => {
    if(!confirm('Remove the signature from Test Result PDFs?')) return;
    await remove(ref(db, 'config/signatureImageUrl'));
    loadSignatureUrlSetting();
  };

  window.loadSignatureUrlSetting = async () => {
    const preview = document.getElementById('tr-signature-preview');
    const previewImg = document.getElementById('tr-signature-preview-img');
    if(!preview) return;
    const snap = await get(child(ref(db), 'config/signatureImageUrl'));
    if(snap.exists()) {
      previewImg.src = snap.val();
      preview.style.display = 'block';
    } else {
      preview.style.display = 'none';
    }
  };

  // ── Academy logo: uploaded once by admin, replaces the 🎓 emoji everywhere ──
  window.saveAcademyLogo = async () => {
    const fileInput = document.getElementById('logo-file');
    const file = fileInput && fileInput.files[0];
    if(!file) return alert('Please choose a logo image file first!');
    if(file.size > 500 * 1024) return alert('File is too large! Max size is 500 KB.');

    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('File read failed'));
      r.readAsDataURL(file);
    });

    await set(ref(db, 'config/academyLogoUrl'), dataUrl);
    fileInput.value = '';
    alert('✅ Logo saved! It now appears across the site.');
    loadAcademyLogoSetting();
    applyAcademyLogo();
  };

  window.removeAcademyLogo = async () => {
    if(!confirm('Remove the custom logo and go back to the 🎓 icon?')) return;
    await remove(ref(db, 'config/academyLogoUrl'));
    loadAcademyLogoSetting();
    applyAcademyLogo();
  };

  window.loadAcademyLogoSetting = async () => {
    const preview = document.getElementById('logo-preview');
    const previewImg = document.getElementById('logo-preview-img');
    if(!preview) return;
    const snap = await get(child(ref(db), 'config/academyLogoUrl'));
    if(snap.exists()) {
      previewImg.src = snap.val();
      preview.style.display = 'block';
    } else {
      preview.style.display = 'none';
    }
  };

  // Swaps every 🎓 icon on the page for the uploaded logo (or restores the emoji if none is set)
  window.applyAcademyLogo = async () => {
    try {
      const snap = await get(child(ref(db), 'config/academyLogoUrl'));
      const logoUrl = snap.exists() ? snap.val() : null;
      document.querySelectorAll('.academy-logo-icon').forEach(el => {
        el.innerHTML = logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="Skill Circle Academy logo">` : '🎓';
      });
    } catch(e) { console.warn('applyAcademyLogo failed:', e); }
  };

  window.loadTestResultsPreview = async () => {
    const sId = document.getElementById('tr-student-id').value.trim();
    const overview = document.getElementById('admin-testresults-overview');
    const tbody = document.getElementById('admin-testresults-preview');
    const label = document.getElementById('tr-preview-id');
    if(!tbody) return;
    if(!sId) { overview.innerHTML = ''; tbody.innerHTML = ''; if(label) label.innerText = ''; return; }
    if(label) label.innerText = `for ID: ${sId}`;

    const snap = await get(child(ref(db), `testResults/${sId}`));
    if(!snap.exists()) {
      overview.innerHTML = '';
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:20px;">No test results added yet for this student.</td></tr>`;
      return;
    }
    const results = snap.val();
    const entries = Object.entries(results).map(([key, r]) => ({ key, ...r }))
      .sort((a, b) => (a.subject || '').localeCompare(b.subject || '') || (a.testNo || 0) - (b.testNo || 0));

    overview.innerHTML = overallGpaCard(entries, '📈 Overall GPA (All Subjects & Tests)');

    tbody.innerHTML = entries.map(r => `
      <tr>
        <td style="font-weight:700;">${escapeHtml(r.subject)}</td>
        <td style="font-family:var(--mono);">Test ${r.testNo}</td>
        <td style="font-family:var(--mono);">${r.obtainedMarks} / ${r.totalMarks}</td>
        <td style="font-family:var(--mono); color:var(--text-dim);">${parseFloat(r.percentage).toFixed(1)}%</td>
        <td style="font-weight:700; color:var(--accent);">${escapeHtml(r.grade)}</td>
        <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${parseFloat(r.gpa).toFixed(2)}</td>
        <td style="display:flex; gap:5px; flex-wrap:wrap;">
          <button class="btn-sm tr-edit-btn" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);" data-sid="${escapeHtml(sId)}" data-key="${escapeHtml(r.key)}" data-subject="${escapeHtml(r.subject)}" data-total="${r.totalMarks}" data-obtained="${r.obtainedMarks}">✏️</button>
          <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteTestResult('${sId}','${r.key}')">🗑️</button>
        </td>
      </tr>
    `).join('');

    tbody.querySelectorAll('.tr-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        openTestResultEditModal(btn.dataset.sid, btn.dataset.key, btn.dataset.subject, btn.dataset.total, btn.dataset.obtained);
      });
    });
  };

  // ── Student view (read-only) ──
  window.loadStudentTestResults = async () => {
    const overview = document.getElementById('student-testresults-overview');
    const tbody = document.getElementById('student-testresults-table');
    if(!tbody || !currentSession) return;

    const snap = await get(child(ref(db), `testResults/${currentSession.id}`));
    if(!snap.exists()) {
      overview.innerHTML = '';
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:24px;">No test results published yet.</td></tr>`;
      window._myTestResultsCache = null;
      return;
    }
    const results = snap.val();
    const entries = Object.entries(results).map(([key, r]) => ({ key, ...r }))
      .sort((a, b) => (a.subject || '').localeCompare(b.subject || '') || (a.testNo || 0) - (b.testNo || 0));

    overview.innerHTML = overallGpaCard(entries, '📈 Your Overall GPA (All Subjects & Tests)');
    window._myTestResultsCache = entries;

    tbody.innerHTML = entries.map(r => `
      <tr>
        <td style="font-weight:700;">${escapeHtml(r.subject)}</td>
        <td style="font-family:var(--mono);">Test ${r.testNo}</td>
        <td style="font-family:var(--mono);">${r.obtainedMarks} / ${r.totalMarks}</td>
        <td style="font-family:var(--mono); color:var(--text-dim);">${parseFloat(r.percentage).toFixed(1)}%</td>
        <td style="font-weight:700; color:var(--accent);">${escapeHtml(r.grade)}</td>
        <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${parseFloat(r.gpa).toFixed(2)}</td>
      </tr>
    `).join('');
  };

  // ══════════════════════════════════════════
  //  LEADERBOARD — ranks every student by avg GPA across all their Test Results
  // ══════════════════════════════════════════
  // Ranks students by their average GPA across all Test Results.
  // Shared by the Leaderboard page and the dashboard ranking so both always agree.
  function rankStudentsByGpa(allResults) {
    return Object.entries(allResults || {}).map(([studentId, entriesObj]) => {
      const entries = Object.values(entriesObj || {}).filter(e => e && typeof e === 'object');
      const avgGpa = entries.length ? entries.reduce((sum, e) => sum + (parseFloat(e.gpa) || 0), 0) / entries.length : 0;
      return { studentId, testsCount: entries.length, avgGpa };
    }).filter(r => r.testsCount > 0)
      .sort((a, b) => b.avgGpa - a.avgGpa);
  }

  // ── Student dashboard: photo cards for the top-ranked students ──
  // Shows ranks 1-3 and the last two students. Only those few profiles are fetched,
  // so the dashboard stays light.
  window.loadDashRanking = async () => {
    const grid = document.getElementById('dash-ranking-grid');
    if(!grid) return;
    const note = msg => { grid.innerHTML = ''; const d = document.createElement('div'); d.className = 'rank-empty'; d.textContent = msg; grid.appendChild(d); };
    try {
      const snap = await get(child(ref(db), 'testResults'));
      const ranked = snap.exists() ? rankStudentsByGpa(snap.val()) : [];
      if(ranked.length === 0) return note('No test results published yet.');

      const total = ranked.length;
      const topCount = Math.min(3, total);
      const tailStart = Math.max(topCount, total - 2);          // never repeats a student from the top 3
      const top = ranked.slice(0, topCount).map((r, i) => ({ ...r, rank: i + 1 }));
      const last = ranked.slice(tailStart).map((r, i) => ({ ...r, rank: tailStart + i + 1 }));
      const shown = [...top, ...last];

      const profiles = await Promise.all(shown.map(r =>
        get(child(ref(db), `publicProfiles/${r.studentId}`)).then(x => (x.exists() ? x.val() : {})).catch(() => ({}))
      ));
      shown.forEach((r, i) => { r.name = profiles[i].name || r.studentId; r.profilePic = profiles[i].profilePic || ''; });
      window._leaderboardCache = shown;   // lets the results popup show the student's name

      const medals = ['🥇', '🥈', '🥉'];
      grid.innerHTML = '';
      shown.forEach((r, i) => {
        // a "⋯" between the top 3 and the last two, when students in between are not shown
        if(i === top.length && last.length && last[0].rank > top.length + 1) {
          const gap = document.createElement('div');
          gap.className = 'rank-gap'; gap.textContent = '⋯'; gap.setAttribute('aria-hidden', 'true');
          grid.appendChild(gap);
        }
        const card = document.createElement('div');
        card.className = 'rank-card';
        card.addEventListener('click', () => viewLeaderboardStudentResults(r.studentId));

        const photo = document.createElement('div');
        photo.className = 'rank-photo';
        const initials = (r.name || '').trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '👤';
        const showInitials = () => { photo.querySelectorAll('img').forEach(im => im.remove()); photo.appendChild(document.createTextNode(initials)); };
        if(r.profilePic) {
          const img = document.createElement('img');
          img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';   // the name is printed right below, so no alt text flashes while the photo loads
          img.addEventListener('error', showInitials);
          img.src = r.profilePic;
          photo.appendChild(img);
        } else {
          photo.appendChild(document.createTextNode(initials));
        }
        const badge = document.createElement('span');
        badge.className = 'rank-badge';
        badge.textContent = medals[r.rank - 1] || `#${r.rank}`;
        photo.appendChild(badge);

        const nameBtn = document.createElement('button');
        nameBtn.type = 'button'; nameBtn.className = 'rank-name'; nameBtn.textContent = r.name;

        const gpa = document.createElement('div');
        gpa.className = 'rank-gpa';
        const gpaColor = r.avgGpa >= 4 ? 'var(--green-text)' : r.avgGpa >= 2.5 ? 'var(--gold-text)' : 'var(--red-text)';
        gpa.innerHTML = `GPA <b style="color:${gpaColor};">${r.avgGpa.toFixed(2)}</b>`;

        card.appendChild(photo); card.appendChild(nameBtn); card.appendChild(gpa);
        grid.appendChild(card);
      });
    } catch(e) {
      console.warn('loadDashRanking failed:', e);
      note('Could not load the ranking right now.');
    }
  };

  window.loadLeaderboard = async () => {
    const tbody = document.getElementById('leaderboard-table-body');
    if(!tbody) return;
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:24px;">⏳ Loading...</td></tr>`;

    const [resultsSnap, profilesSnap] = await Promise.all([
      get(child(ref(db), 'testResults')),
      get(child(ref(db), 'publicProfiles'))   // names only; students are not allowed to list `users`
    ]);
    const users = profilesSnap.exists() ? (profilesSnap.val() || {}) : {};

    if(!resultsSnap.exists()) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:24px;">No test results published yet.</td></tr>`;
      return;
    }

    const ranked = rankStudentsByGpa(resultsSnap.val()).map(r => {
      const u = users[r.studentId] || {};
      return { ...r, name: u.name || r.studentId };
    });

    window._leaderboardCache = ranked;

    const medals = ['🥇', '🥈', '🥉'];
    tbody.innerHTML = ranked.map((r, i) => {
      const rankDisplay = medals[i] || `#${i + 1}`;
      const gpaColor = r.avgGpa >= 4 ? 'var(--green-text)' : r.avgGpa >= 2.5 ? 'var(--gold-text)' : 'var(--red-text)';
      return `
        <tr class="leaderboard-row" style="cursor:pointer;" data-sid="${escapeHtml(r.studentId)}">
          <td style="font-size:16px; font-weight:800;">${rankDisplay}</td>
          <td style="font-weight:700;">${escapeHtml(r.name)}</td>
          <td style="font-family:var(--mono); color:var(--accent);">${escapeHtml(r.studentId)}</td>
          <td style="font-family:var(--mono); color:var(--text-dim);">${r.testsCount}</td>
          <td style="font-family:var(--mono); font-weight:800; color:${gpaColor};">${r.avgGpa.toFixed(2)}</td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('.leaderboard-row').forEach(row => {
      row.addEventListener('click', () => viewLeaderboardStudentResults(row.dataset.sid));
    });
  };

  // ── View any student's full Test Results from the Leaderboard ──
  window.viewLeaderboardStudentResults = async (studentId) => {
    const entry = (window._leaderboardCache || []).find(r => r.studentId === studentId);
    const modal = document.getElementById('leaderboard-detail-modal');
    const title = document.getElementById('leaderboard-detail-title');
    const summary = document.getElementById('leaderboard-detail-summary');
    const tbody = document.getElementById('leaderboard-detail-table');

    title.innerText = `📝 ${entry ? entry.name : studentId}'s Test Results`;
    summary.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">Loading...</div>`;
    tbody.innerHTML = '';
    modal.style.display = 'flex';

    try {
      const snap = await get(child(ref(db), `testResults/${studentId}`));
      if(!snap.exists() || !snap.val()) {
        summary.innerHTML = '';
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:20px;">No test results found.</td></tr>`;
        return;
      }
      // Guard against any malformed/incomplete entries (e.g. missing fields)
      // so one bad record doesn't break the whole view for this student.
      const entries = Object.values(snap.val())
        .filter(r => r && typeof r === 'object')
        .sort((a, b) => (a.subject || '').localeCompare(b.subject || '') || (a.testNo || 0) - (b.testNo || 0));

      if(entries.length === 0) {
        summary.innerHTML = '';
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:20px;">No test results found.</td></tr>`;
        return;
      }

      summary.innerHTML = overallGpaCard(entries, '📈 Overall GPA (All Subjects & Tests)');
      tbody.innerHTML = entries.map(r => `
        <tr>
          <td style="font-weight:700;">${escapeHtml(r.subject || '—')}</td>
          <td style="font-family:var(--mono);">Test ${r.testNo ?? '—'}</td>
          <td style="font-family:var(--mono);">${r.obtainedMarks ?? '—'} / ${r.totalMarks ?? '—'}</td>
          <td style="font-family:var(--mono); color:var(--text-dim);">${isNaN(parseFloat(r.percentage)) ? '—' : parseFloat(r.percentage).toFixed(1) + '%'}</td>
          <td style="font-weight:700; color:var(--accent);">${escapeHtml(r.grade || '—')}</td>
          <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${isNaN(parseFloat(r.gpa)) ? '—' : parseFloat(r.gpa).toFixed(2)}</td>
        </tr>
      `).join('');
    } catch(err) {
      console.error('viewLeaderboardStudentResults failed:', err);
      summary.innerHTML = '';
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--red-text); padding:20px;">⚠️ Couldn't load this student's results. (${escapeHtml(err.message || 'unknown error')})</td></tr>`;
    }
  };

  window.closeLeaderboardDetailModal = () => {
    document.getElementById('leaderboard-detail-modal').style.display = 'none';
  };


  window.downloadMyTestResultsPdf = async () => {
    if(!currentSession || currentSession.role === 'admin') return; // safety: students only
    const entries = window._myTestResultsCache;
    if(!entries || entries.length === 0) {
      return alert('No test results to download yet.');
    }
    if(!(await ensurePdfTools())) {
      return alert('Download tool failed to load. Please check your internet connection and try again.');
    }

    const { jsPDF } = window.jspdf;
    const avgGpa = entries.reduce((sum, e) => sum + (parseFloat(e.gpa) || 0), 0) / entries.length;

    // Fetch the admin-uploaded signature (if any) — stored as base64, so it
    // embeds directly into the canvas with no cross-origin issues at all.
    const sigSnap = await get(child(ref(db), 'config/signatureImageUrl'));
    const sigDataUrl = sigSnap.exists() ? sigSnap.val() : null;
    const signatureBlock = sigDataUrl
      ? `<div style="text-align:center; margin-top:26px;">
           <img src="${sigDataUrl}" style="height:60px; object-fit:contain;">
           <div style="border-top:1px solid #ccc; width:180px; margin:4px auto 0; padding-top:4px; font-size:11px; color:#888;">Authorized Signature</div>
         </div>`
      : '';

    // Build a clean, offscreen printable version for the PDF
    const temp = document.createElement('div');
    temp.style.cssText = 'position:fixed; left:-9999px; top:0; width:700px; background:#ffffff; padding:32px; font-family:Segoe UI, Arial, sans-serif;';
    temp.innerHTML = `
      <div style="text-align:center; margin-bottom:20px;">
        <div style="font-size:22px; font-weight:800; color:#4f8ef7;">Skill Circle Academy</div>
        <div style="font-size:12px; color:#888; margin-top:3px;">Test Results</div>
      </div>
      <table style="width:100%; border-collapse:collapse; font-size:13px; margin-bottom:20px; border:1px solid #e2e2e2;">
        <tbody>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; width:30%; border:1px solid #e2e2e2;">Student Name</td>
            <td style="padding:9px 12px; border:1px solid #e2e2e2;">${escapeHtml(currentSession.name)}</td>
          </tr>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; border:1px solid #e2e2e2;">Student ID</td>
            <td style="padding:9px 12px; font-family:'Courier New',monospace; border:1px solid #e2e2e2;">${escapeHtml(currentSession.id)}</td>
          </tr>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; border:1px solid #e2e2e2;">Institution</td>
            <td style="padding:9px 12px; border:1px solid #e2e2e2;">${escapeHtml(currentSession.institution || 'Not Set')}</td>
          </tr>
        </tbody>
      </table>
      <div style="text-align:center; padding:18px; background:#f4f5fa; border-radius:10px; margin-bottom:20px;">
        <div style="font-size:32px; font-weight:800; color:#f0b429; font-family:'Courier New',monospace;">${avgGpa.toFixed(2)}</div>
        <div style="font-size:11px; color:#888; font-weight:600;">OVERALL GPA — Averaged across ${entries.length} test${entries.length === 1 ? '' : 's'} (all subjects combined)</div>
      </div>
      <table style="width:100%; border-collapse:collapse; font-size:13px;">
        <thead>
          <tr style="background:#f4f5fa;">
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Subject</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Test No</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Marks</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Grade</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">GPA</th>
          </tr>
        </thead>
        <tbody>
          ${entries.map(r => `
            <tr style="${r.grade === 'F' ? 'background:#fef2f2;' : ''}">
              <td style="padding:10px; border-bottom:1px solid #eee; font-weight:700;">${escapeHtml(r.subject)}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-family:'Courier New',monospace;">Test ${r.testNo}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-family:'Courier New',monospace;">${r.obtainedMarks} / ${r.totalMarks}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-weight:700; color:${r.grade === 'F' ? '#f87171' : '#4f8ef7'};">${escapeHtml(r.grade)}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-family:'Courier New',monospace; color:#22c55e; font-weight:700;">${parseFloat(r.gpa).toFixed(2)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ${signatureBlock}
      <div style="text-align:center; margin-top:16px; font-size:10.5px; color:#999;">© 2026 Skill Circle Academy</div>
    `;
    document.body.appendChild(temp);

    try {
      const canvas = await html2canvas(temp, { backgroundColor: '#ffffff', scale: 2, useCORS: true });
      const imgData = canvas.toDataURL('image/png');

      // A4 page (210mm × 297mm), image scaled to fit the page width with margins
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const margin = 10;
      const imgWidth = pageWidth - margin * 2;
      const imgHeight = (canvas.height * imgWidth) / canvas.width;
      pdf.addImage(imgData, 'PNG', margin, margin, imgWidth, imgHeight);
      pdf.save(`Test_Results_${currentSession.id}.pdf`);
    } catch(e) {
      alert('Download failed. Please try again.');
    } finally {
      document.body.removeChild(temp);
    }
  };




  // ── EXAMS (Admin: add / edit / delete for one student) ──
  window.uploadExam = () => {
    const sId = document.getElementById('exam-student-id').value.trim();
    const name = document.getElementById('exam-student-name').value.trim();
    const date = document.getElementById('exam-date').value;
    const subject = document.getElementById('exam-subject').value.trim();
    const topics = document.getElementById('exam-topics').value.trim();
    if(!sId || !date || !subject) return alert('Please fill in Student ID, Exam Date, and Subject.');

    const key = `${date}_${Date.now()}`;
    set(ref(db, `exams/${sId}/${key}`), { date, subject, topics, studentName: name })
    .then(() => {
      alert(`Exam entry added for ${name || 'student'} (ID: ${sId})!`);
      document.getElementById('exam-date').value = '';
      document.getElementById('exam-subject').value = '';
      document.getElementById('exam-topics').value = '';
      loadExamPreview();
    });
  };

  window.loadExamPreview = async () => {
    const sId = document.getElementById('exam-student-id').value.trim();
    const tbody = document.getElementById('admin-exam-preview');
    const label = document.getElementById('exam-preview-id');
    if(!sId) { tbody.innerHTML = ''; label.innerText = ''; return; }
    label.innerText = `(ID: ${sId})`;
    const snapshot = await get(child(ref(db), `exams/${sId}`));
    if(snapshot.exists()) {
      const data = snapshot.val();
      const entries = Object.entries(data).map(([key, e]) => ({ key, ...e }));
      entries.sort((a, b) => new Date(a.date) - new Date(b.date));
      tbody.innerHTML = entries.map(e => `
        <tr>
          <td style="font-family:var(--mono); color:var(--purple-text); font-weight:600;">${formatExamDate(e.date)}</td>
          <td style="font-weight:600; color:var(--accent);">${e.subject}</td>
          <td>${e.topics || '—'}</td>
          <td style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn-sm" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);" onclick="openExamEditModal('${sId}','${e.key}','${e.date}','${(e.subject||'').replace(/'/g,"\\'")}','${(e.topics||'').replace(/'/g,"\\'")}')">✏️ Edit</button>
            <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteExamEntry('${sId}','${e.key}')">Delete</button>
          </td>
        </tr>
      `).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted); padding:16px;">No exams found.</td></tr>`;
    }
  };

  window.deleteExamEntry = async (sId, key) => {
    if(!confirm('Delete this exam entry?')) return;
    await remove(ref(db, `exams/${sId}/${key}`));
    loadExamPreview();
    loadAllExamsPreview();
  };

  window.openExamEditModal = (sId, key, date, subject, topics) => {
    document.getElementById('er-exam-student-id').value = sId;
    document.getElementById('er-exam-key').value = key;
    document.getElementById('er-exam-date').value = date;
    document.getElementById('er-exam-subject').value = subject;
    document.getElementById('er-exam-topics').value = topics;
    document.getElementById('edit-exam-modal').style.display = 'flex';
  };

  window.closeExamEditModal = () => {
    document.getElementById('edit-exam-modal').style.display = 'none';
  };

  window.saveExamEdit = async () => {
    const sId = document.getElementById('er-exam-student-id').value;
    const key = document.getElementById('er-exam-key').value;
    const date = document.getElementById('er-exam-date').value;
    const subject = document.getElementById('er-exam-subject').value.trim();
    const topics = document.getElementById('er-exam-topics').value.trim();
    if(!date || !subject) return alert('Please fill in Exam Date and Subject.');
    await update(ref(db), { [`/exams/${sId}/${key}/date`]: date, [`/exams/${sId}/${key}/subject`]: subject, [`/exams/${sId}/${key}/topics`]: topics });
    closeExamEditModal();
    loadExamPreview();
    loadAllExamsPreview();
  };

  // ── EXAMS (Admin: overview of every student's exams) ──
  window.loadAllExamsPreview = async () => {
    const tbody = document.getElementById('admin-all-exams');
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:16px;">⏳ Loading...</td></tr>`;
    const [users, examsSnap] = await Promise.all([
      fetchUsersData(),
      get(child(ref(db), 'exams'))
    ]);
    if(!examsSnap.exists()) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:16px;">No exams scheduled for any student yet.</td></tr>`;
      return;
    }
    const examsData = examsSnap.val();
    let rows = [];
    Object.entries(examsData).forEach(([sId, studentExams]) => {
      const name = (users[sId] && users[sId].name) || 'Unknown';
      Object.values(studentExams).forEach(e => {
        rows.push({ sId, name, date: e.date, subject: e.subject, topics: e.topics || '—' });
      });
    });
    rows.sort((a, b) => new Date(a.date) - new Date(b.date));
    tbody.innerHTML = rows.map(r => `
      <tr>
        <td style="font-family:var(--mono);">${escapeHtml(r.sId)}</td>
        <td style="font-weight:600;">${escapeHtml(r.name)}</td>
        <td style="font-family:var(--mono); color:var(--purple-text); font-weight:600;">${formatExamDate(r.date)}</td>
        <td style="font-weight:600; color:var(--accent);">${escapeHtml(r.subject)}</td>
        <td>${escapeHtml(r.topics)}</td>
      </tr>
    `).join('');
  };
  async function getFullRoutineText(sId) {
    const emptyMsg = '<p style="padding:10px; color:#888;">No routine entries remaining.</p>';
    const snapshot = await get(child(ref(db), `routine/${sId}`));
    if(!snapshot.exists()) return emptyMsg;
    const dayOrder = ["Saturday","Sunday","Monday","Tuesday","Wednesday","Thursday","Friday"];
    const entries = Object.values(snapshot.val());
    entries.sort((a, b) => dayOrder.indexOf(a.day) - dayOrder.indexOf(b.day));
    if(entries.length === 0) return emptyMsg;

    const rows = entries.map((r, i) => `
    <tr style="background:${i % 2 === 0 ? '#eef0ff' : '#ffffff'};">
      <td style="padding:10px; font-weight:bold; color:#4f8ef7;">${r.day}</td>
      <td style="padding:10px;">${r.time}</td>
      <td style="padding:10px;">${r.subject}</td>
    </tr>`).join('');

    return `
    <table style="width:100%; border-collapse:collapse;">
      <tr style="background:#4f8ef7;">
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Day</td>
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Time</td>
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Subject</td>
      </tr>${rows}
    </table>`;
  }

  // ── Pending routine changes (queued locally; NOT emailed until admin clicks Save & Notify) ──
  window.__routinePendingChanges = window.__routinePendingChanges || {};

  function queueRoutineChange(sId, action, day, time, subject) {
    if(!window.__routinePendingChanges[sId]) window.__routinePendingChanges[sId] = [];
    window.__routinePendingChanges[sId].push({ action, day, time, subject });
    updateRoutineSaveButton(sId);
  }

  window.updateRoutineSaveButton = (sIdOverride) => {
    const sId = sIdOverride || document.getElementById('routine-student-id').value.trim();
    const btn = document.getElementById('routine-save-notify-btn');
    const countEl = document.getElementById('routine-pending-count');
    const pending = (sId && window.__routinePendingChanges[sId]) || [];
    if(!sId || pending.length === 0) {
      btn.style.display = 'none';
      return;
    }
    btn.style.display = 'inline-flex';
    countEl.textContent = `(${pending.length})`;
  };

  // Builds an HTML table summarizing every add/update/remove queued since the last send.
  function buildChangesSummaryHtml(changes) {
    const rows = changes.map((c, i) => `
    <tr style="background:${i % 2 === 0 ? '#eef0ff' : '#ffffff'};">
      <td style="padding:10px; font-weight:bold; color:#4f8ef7;">${c.action}</td>
      <td style="padding:10px;">${c.day}</td>
      <td style="padding:10px;">${c.time}</td>
      <td style="padding:10px;">${c.subject}</td>
    </tr>`).join('');
    return `
    <table style="width:100%; border-collapse:collapse;">
      <tr style="background:#4f8ef7;">
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Action</td>
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Day</td>
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Time</td>
        <td style="padding:10px; font-weight:bold; color:#ffffff;">Subject</td>
      </tr>${rows}
    </table>`;
  }

  // ── Sends ONE email covering everything queued for this student since the last send ──
  window.sendRoutineUpdateEmail = async () => {
    const sId = document.getElementById('routine-student-id').value.trim();
    const changes = window.__routinePendingChanges[sId] || [];
    if(!sId || changes.length === 0) return alert('No unsaved routine changes for this student yet.');
    try {
      const userSnap = await get(child(ref(db), `users/${sId}`));
      if(!userSnap.exists()) return alert('Student not found.');
      const student = userSnap.val();
      const studentEmail = student.email || null;
      const studentName  = student.name  || `Student ${sId}`;
      if(!studentEmail) { alert('This student has no email on file — changes saved, but no notification sent.'); window.__routinePendingChanges[sId] = []; updateRoutineSaveButton(sId); return; }

      const routine_list = await getFullRoutineText(sId);
      const changes_summary = buildChangesSummaryHtml(changes);
      const last = changes[changes.length - 1];
      const action = changes.length === 1 ? last.action : 'Updated';

      await window.emailjs.send('service_fovxkyt', 'template_hha0hv2', {
        to_email: studentEmail,
        to_name:  studentName,
        day: last.day, time: last.time, subject: last.subject, action,
        changes_summary,
        routine_list
      }, { publicKey: '9Z9KCFyVHNR_NUoqk' });

      window.__routinePendingChanges[sId] = [];
      updateRoutineSaveButton(sId);
      alert(`Routine update email sent to ${studentName}!`);
    } catch(err) {
      console.error('Routine notification email failed:', err);
      alert('Failed to send the routine email. Please try again.');
    }
  };

  window.uploadRoutine = () => {
    const sId = document.getElementById('routine-student-id').value.trim();
    const name = document.getElementById('routine-student-name').value.trim();
    const day = document.getElementById('routine-day').value;
    const time = document.getElementById('routine-time').value.trim();
    const subject = document.getElementById('routine-subject').value.trim();

    if(!sId || !name || !time || !subject) return alert("All fields are required!");

    const key = `${day}_${Date.now()}`;
    set(ref(db, `routine/${sId}/${key}`), { day, time, subject, studentName: name })
    .then(() => {
      alert(`Routine entry added for ${name} (ID: ${sId})! Click "Save & Notify Student" when you're done making changes.`);
      document.getElementById('routine-time').value = '';
      document.getElementById('routine-subject').value = '';
      loadRoutinePreview();
      queueRoutineChange(sId, 'Added', day, time, subject);
    });
  };

  // ── Admin Preview Functions ──

  window.loadRoutinePreview = async () => {
    const sId = document.getElementById('routine-student-id').value.trim();
    const tbody = document.getElementById('admin-routine-preview');
    const label = document.getElementById('routine-preview-id');
    updateRoutineSaveButton(sId);
    if(!sId) { tbody.innerHTML = ''; label.innerText = ''; return; }
    label.innerText = `for ID: ${sId}`;
    const snapshot = await get(child(ref(db), `routine/${sId}`));
    if(snapshot.exists()) {
      const dayOrder = ["Saturday","Sunday","Monday","Tuesday","Wednesday","Thursday","Friday"];
      const entries = Object.entries(snapshot.val()).sort((a,b) => dayOrder.indexOf(a[1].day) - dayOrder.indexOf(b[1].day));
      tbody.innerHTML = entries.map(([key, r]) => `
        <tr>
          <td style="font-weight:600; color:var(--purple-text);">${r.day}</td>
          <td style="font-family:var(--mono); color:var(--cyan-text); font-size:13px;">${r.time}</td>
          <td>${r.subject}</td>
          <td style="display:flex; gap:5px; flex-wrap:wrap;">
            <button class="btn-sm" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);" onclick="openRoutineEditModal('${sId}','${key}','${r.day}','${r.time.replace(/'/g,"\\'")}','${r.subject.replace(/'/g,"\\'")}')">✏️ Edit</button>
            <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteRoutineEntry('${sId}','${key}','${r.day}','${r.time.replace(/'/g,"\\'")}','${r.subject.replace(/'/g,"\\'")}')">Delete</button>
          </td>
        </tr>
      `).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted); padding:16px;">No routine found.</td></tr>`;
    }
  };

  // ── Delete a single day's routine entry, then email the student the FULL remaining routine ──
  window.deleteRoutineEntry = async (sId, key, day, time, subject) => {
    if(!confirm(`Delete the ${day} routine entry for ID ${sId}?`)) return;
    await remove(ref(db, `routine/${sId}/${key}`));
    loadRoutinePreview();
    queueRoutineChange(sId, 'Removed', day, time, subject);
  };

  // Scores satisfaction levels to compute an overall average for a student's homework
  function overallSatisfactionCard(entries) {
    const scoreMap = { 'Excellent': 5, 'Good': 4, 'Average': 3, 'Needs Improvement': 2, 'Not Submitted': 1 };
    const emojiMap = { 'Excellent': '⭐', 'Good': '👍', 'Average': '😐', 'Needs Improvement': '👎', 'Not Submitted': '❌' };
    const total = entries.length;
    const rated = entries.filter(h => h.satisfaction && scoreMap[h.satisfaction]);

    if(rated.length === 0) {
      return `
        <div class="card" style="text-align:center; background:linear-gradient(135deg,rgba(245,158,11,0.08),rgba(245,158,11,0.03)); border:1.5px solid rgba(245,158,11,0.2);">
          <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.5px;">⭐ Overall Homework Satisfaction</div>
          <div style="font-size:13px; color:var(--text-muted); margin-top:8px;">No feedback given yet (${total} homework${total === 1 ? '' : 's'} assigned)</div>
        </div>`;
    }

    const avgScore = rated.reduce((sum, h) => sum + scoreMap[h.satisfaction], 0) / rated.length;
    let nearestLabel = 'Average', smallestDiff = Infinity;
    Object.entries(scoreMap).forEach(([label, score]) => {
      const diff = Math.abs(score - avgScore);
      if(diff < smallestDiff) { smallestDiff = diff; nearestLabel = label; }
    });
    const color = avgScore >= 4 ? 'var(--green-text)' : avgScore >= 3 ? 'var(--gold-text)' : 'var(--red-text)';

    const counts = {};
    rated.forEach(h => { counts[h.satisfaction] = (counts[h.satisfaction] || 0) + 1; });
    const breakdown = Object.keys(scoreMap).map(label => `${emojiMap[label]} ${counts[label] || 0}`).join(' &nbsp;•&nbsp; ');

    return `
      <div class="card" style="text-align:center; background:linear-gradient(135deg,rgba(245,158,11,0.08),rgba(245,158,11,0.03)); border:1.5px solid rgba(245,158,11,0.2);">
        <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.5px;">⭐ Overall Homework Satisfaction</div>
        <div style="font-size:32px; font-weight:800; color:${color}; margin:6px 0;">${emojiMap[nearestLabel]} ${escapeHtml(nearestLabel)}</div>
        <div style="font-size:12px; color:var(--text-muted); font-weight:600;">Average score ${avgScore.toFixed(1)} / 5.0 — based on ${rated.length} of ${total} homework${total === 1 ? '' : 's'} reviewed</div>
        <div style="font-size:12px; color:var(--text-dim); margin-top:10px;">${breakdown}</div>
      </div>`;
  }

  window.loadHomeworkPreview = async () => {
    const sId = document.getElementById('hw-student-id').value.trim();
    const tbody = document.getElementById('admin-hw-preview');
    const label = document.getElementById('hw-preview-id');
    const overview = document.getElementById('hw-overall-satisfaction');
    if(!sId) { tbody.innerHTML = ''; label.innerText = ''; if(overview) overview.innerHTML = ''; return; }
    label.innerText = `for ID: ${sId}`;
    const snapshot = await get(child(ref(db), `homeworks/${sId}`));
    const satisfactionEmoji = { 'Excellent':'⭐', 'Good':'👍', 'Average':'😐', 'Needs Improvement':'👎', 'Not Submitted':'❌' };
    if(snapshot.exists()) {
      const entries = Object.entries(snapshot.val());
      if(overview) overview.innerHTML = overallSatisfactionCard(entries.map(([, h]) => h));
      tbody.innerHTML = entries.map(([key, h]) => {
        const fileCell = h.fileData
          ? `<a href="${h.fileData}" download="${h.fileName||'file'}" class="btn-sm" style="background:rgba(52,211,153,0.1);border-color:rgba(52,211,153,0.3);color:var(--green-text);">📎 ${escapeHtml(h.fileName||'file')}</a>`
          : `<span style="color:var(--text-muted); font-size:12px;">No file</span>`;
        const feedbackCell = h.satisfaction
          ? `<div style="font-size:12px;"><strong>${satisfactionEmoji[h.satisfaction]||''} ${escapeHtml(h.satisfaction)}</strong>${h.remark ? `<br><span style="color:var(--text-muted); font-size:11px;">${escapeHtml(h.remark)}</span>` : ''}</div>`
          : `<span style="color:var(--text-muted); font-size:12px;">Not set</span>`;
        return `
          <tr>
            <td style="font-family:var(--mono); color:var(--accent);">${escapeHtml(h.code)}</td>
            <td>${escapeHtml(h.desc)}</td>
            <td style="color:var(--red-text);">${formatDeadline(h.deadline)}</td>
            <td>${fileCell}</td>
            <td>${feedbackCell}</td>
            <td style="display:flex; gap:5px; flex-wrap:wrap;">
              <button class="btn-sm hwf-edit-btn" style="background:rgba(245,158,11,0.1);border-color:rgba(245,158,11,0.3);color:var(--gold-text);" data-sid="${escapeHtml(sId)}" data-key="${escapeHtml(key)}" data-satisfaction="${escapeHtml(h.satisfaction||'')}" data-remark="${escapeHtml(h.remark||'')}">⭐</button>
              <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteEntry('homeworks/${sId}/${key}', loadHomeworkPreview)">Delete</button>
            </td>
          </tr>
        `;
      }).join('');
      tbody.querySelectorAll('.hwf-edit-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          openHwFeedbackModal(btn.dataset.sid, btn.dataset.key, btn.dataset.satisfaction, btn.dataset.remark);
        });
      });
    } else {
      if(overview) overview.innerHTML = '';
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:16px;">No homework found.</td></tr>`;
    }
  };

  window.openHwFeedbackModal = (sId, key, satisfaction, remark) => {
    document.getElementById('hwf-sid').value = sId;
    document.getElementById('hwf-key').value = key;
    document.getElementById('hwf-satisfaction').value = satisfaction || '';
    document.getElementById('hwf-remark').value = remark || '';
    document.getElementById('edit-hwfeedback-modal').style.display = 'flex';
  };

  window.closeHwFeedbackModal = () => {
    document.getElementById('edit-hwfeedback-modal').style.display = 'none';
  };

  window.saveHwFeedback = async () => {
    const sId = document.getElementById('hwf-sid').value;
    const key = document.getElementById('hwf-key').value;
    const satisfaction = document.getElementById('hwf-satisfaction').value;
    const remark = document.getElementById('hwf-remark').value.trim();

    await update(ref(db, `homeworks/${sId}/${key}`), { satisfaction, remark });
    closeHwFeedbackModal();
    loadHomeworkPreview();
  };

  window.deleteEntry = async (path, refreshFn) => {
    if(!confirm("Are you sure you want to delete this entry?")) return;
    await remove(ref(db, path));
    refreshFn();
  };

  // ── Populate every admin "Select a student..." dropdown with the current student list ──
  window.populateAllStudentDropdowns = async () => {
    const dropdownIds = ['routine-student-id','exam-student-id','pay-student-id','class-student-id','hw-student-id','syl-student-id','tr-student-id','gpaappr-student-id'];
    const users = await fetchUsersData();
    let optionsHtml = '<option value="">Select a student...</option>';
    if(Object.keys(users).length) {
      const students = Object.entries(users)
        .filter(([id, u]) => u.role !== 'admin' && (u.status || 'Present') === 'Present')
        .map(([id, u]) => ({ id, name: u.name || `Student ${id}` }))
        .sort((a, b) => a.name.localeCompare(b.name));
      optionsHtml += students.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (ID: ${escapeHtml(s.id)})</option>`).join('');
    }
    dropdownIds.forEach(elId => {
      const el = document.getElementById(elId);
      if(!el) return;
      const prevValue = el.value;
      el.innerHTML = optionsHtml;
      if(prevValue) el.value = prevValue;
    });
  };

  // ── Fetch student name as admin selects a student ──
  window.fetchStudentName = async (inputId, nameInputId, displayId) => {
    const id = document.getElementById(inputId).value.trim();
    const display = document.getElementById(displayId);
    if(!display) return;
    if(!id) { display.innerText = ''; return; }
    const snap = await get(child(ref(db), `users/${id}`));
    if(snap.exists()) {
      const u = snap.val();
      const lvl = u.level ? ` · ${u.level}` : '';
      display.innerText = `👤 ${u.name}${lvl}`;
      display.style.color = 'var(--green-text)';
      if(nameInputId) document.getElementById(nameInputId).value = u.name;
    } else {
      display.innerText = id.length >= 2 ? '⚠️ Student not found' : '';
      display.style.color = 'var(--red-text)';
      if(nameInputId) document.getElementById(nameInputId).value = '';
    }
  };



  async function initUserDash() {
    document.getElementById('user-name-display').innerText = currentSession.name;
    const list = document.getElementById('file-list-user');
    const snapshot = await get(child(ref(db), 'files'));
    // An entry is either a plain name (older data) or a file record {name, fileName, fileData}
    const items = snapshot.exists() ? Object.values(snapshot.val()).map(f => {
      if(f === null || f === undefined) return null;
      if(typeof f !== 'object') return { label: String(f) };
      const label = f.name || f.fileName || f.__value || f.value || '';
      if(!label) return null;
      const canDownload = typeof f.fileData === 'string' && f.fileData.startsWith('data:');
      return { label, href: canDownload ? f.fileData : '', fileName: f.fileName || (label + '.pdf') };
    }).filter(Boolean) : [];
    if(items.length) {
      list.innerHTML = items.map(it => `<div class="notice-item" style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
        <span>📄 ${escapeHtml(it.label)}</span>
        ${it.href ? `<a href="${escapeHtml(it.href)}" download="${escapeHtml(it.fileName)}" class="btn-sm" style="background:rgba(52,211,153,0.1);border-color:rgba(52,211,153,0.3);color:var(--green-text);text-decoration:none;white-space:nowrap;">⬇️ Download</a>` : ''}
      </div>`).join('');
    } else {
      list.innerHTML = `<span style="color:var(--text-muted); font-size:13px;">No notices uploaded yet.</span>`;
    }
    loadDashRanking();
  }

  async function loadStudentPayments() {
    const tbody = document.getElementById('payment-table-body');
    const filterYear = document.getElementById('pay-filter-year')?.value || '';
    const snapshot = await get(child(ref(db), `payments/${currentSession.id}`));
    const savedPayments = snapshot.exists() ? snapshot.val() : {};

    // Build entries supporting both new {year_month: {year,month,...}} and legacy {month: {...}}
    let entries = Object.entries(savedPayments).map(([key, rec]) => {
      if(typeof rec === 'object' && rec !== null) {
        const year  = rec.year  || (key.includes('_') ? key.split('_')[0] : '—');
        const month = rec.month || (key.includes('_') ? key.split('_')[1] : key);
        return { year, month, ...rec };
      }
      return null;
    }).filter(Boolean);

    if(filterYear) entries = entries.filter(e => e.year === filterYear);

    const monthOrder = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    entries.sort((a,b) => {
      if(b.year !== a.year) return (b.year||'').localeCompare(a.year||'');
      return monthOrder.indexOf(a.month) - monthOrder.indexOf(b.month);
    });

    if(entries.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:24px;">No payment records found${filterYear ? ' for '+filterYear : ''}.</td></tr>`;
      return;
    }

    tbody.innerHTML = entries.map(e => {
      const status = e.status || "Pending";
      const payDate = e.date || "Not set";
      const amtDisplay = e.amount
        ? `<span style="font-family:var(--mono); color:var(--gold-text); font-weight:700;">৳ ${parseFloat(e.amount).toLocaleString('en-BD')}</span>`
        : `<span style="color:var(--text-muted);">—</span>`;
      return `
        <tr>
          <td style="font-family:var(--mono); color:var(--purple-text); font-weight:700;">${e.year||'—'}</td>
          <td style="font-weight:600;">${e.month||'—'}</td>
          <td style="color:var(--cyan-text); font-family:var(--mono); font-size:13px;">${payDate}</td>
          <td>${amtDisplay}</td>
          <td><span class="badge badge-${status.toLowerCase()}">${status.toUpperCase()}</span></td>
        </tr>
      `;
    }).join('');
  }
  window.loadStudentPayments = loadStudentPayments;   // the year-filter <select> calls this from an inline onchange

  async function loadStudentClassDates() {
    const tbody = document.getElementById('class-dates-table-body');
    const filterYear = document.getElementById('classdate-filter-year')?.value || '';
    const snapshot = await get(child(ref(db), `classDates/${currentSession.id}`));
    const savedDates = snapshot.exists() ? snapshot.val() : {};

    let entries = Object.entries(savedDates).map(([key, val]) => {
      if(typeof val === 'string') {
        return { year: '—', month: key, dates: val };
      }
      const year  = val.year  || (key.includes('_') ? key.split('_')[0] : '—');
      const month = val.month || (key.includes('_') ? key.split('_')[1] : key);
      return { year, month, dates: val.dates || '' };
    });

    if(filterYear) entries = entries.filter(e => e.year === filterYear);

    const monthOrder = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    entries.sort((a,b) => {
      if(b.year !== a.year) return (b.year||'').localeCompare(a.year||'');
      return monthOrder.indexOf(a.month) - monthOrder.indexOf(b.month);
    });

    if(entries.length === 0) {
      tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted); padding:24px;">No class date records found${filterYear ? ' for '+filterYear : ''}.</td></tr>`;
      return;
    }

    tbody.innerHTML = entries.map(e => `
      <tr>
        <td style="font-family:var(--mono); color:var(--purple-text); font-weight:700;">${e.year}</td>
        <td style="font-weight:600;">${e.month}</td>
        <td style="color:var(--gold-text); font-size:13px;">${e.dates || 'No classes registered'}</td>
      </tr>
    `).join('');
  }
  window.loadStudentClassDates = loadStudentClassDates;   // the year-filter <select> calls this from an inline onchange

  async function loadStudentHomeworks() {
    const tbody = document.getElementById('homework-table-body');
    const snapshot = await get(child(ref(db), `homeworks/${currentSession.id}`));
    const satisfactionEmoji = { 'Excellent':'⭐', 'Good':'👍', 'Average':'😐', 'Needs Improvement':'👎', 'Not Submitted':'❌' };
    if(snapshot.exists()) {
      tbody.innerHTML = Object.values(snapshot.val()).map(h => {
        const fileCell = h.fileData
          ? `<a href="${h.fileData}" download="${h.fileName||'homework-file'}" class="btn-sm" style="background:rgba(52,211,153,0.1);border-color:rgba(52,211,153,0.3);color:var(--green-text);">⬇️ Download</a>`
          : `<span style="color:var(--text-muted); font-size:12px;">—</span>`;
        const feedbackCell = h.satisfaction
          ? `<div style="font-size:12px;"><strong>${satisfactionEmoji[h.satisfaction]||''} ${escapeHtml(h.satisfaction)}</strong>${h.remark ? `<br><span style="color:var(--text-muted); font-size:11px;">${escapeHtml(h.remark)}</span>` : ''}</div>`
          : `<span style="color:var(--text-muted); font-size:12px;">Not reviewed yet</span>`;
        return `
          <tr>
            <td style="font-family:var(--mono); color:var(--accent); font-weight:700;">${escapeHtml(h.code)}</td>
            <td>${escapeHtml(h.desc)}</td>
            <td style="color:var(--red-text); font-weight:600;">${formatDeadline(h.deadline)}</td>
            <td>${fileCell}</td>
            <td>${feedbackCell}</td>
          </tr>
        `;
      }).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:24px;">No homework assigned yet.</td></tr>`;
    }
  }

  // ═══════════════════════════════════════════════════
  //  ADMIN CLASS NOTES MODULE (original simple version)
  // ═══════════════════════════════════════════════════

  window.uploadNote = () => {
    const title   = document.getElementById('note-title').value.trim();
    const subject = document.getElementById('note-subject').value;
    const group   = document.getElementById('note-group').value;
    const path    = document.getElementById('note-path').value.trim();
    const level   = document.getElementById('note-level').value;
    if(!title || !path) return alert('Note title and path/URL are required!');
    set(ref(db, 'notes/' + Date.now()), { title, subject, group, path, level }).then(() => {
      alert('✅ Note published successfully!');
      document.getElementById('note-title').value = '';
      document.getElementById('note-path').value  = '';
      loadAdminNotesPreview();
      allNotesCache = [];
    });
  };

  async function loadAdminNotesPreview() {
    const tbody = document.getElementById('admin-notes-preview');
    if(!tbody) return;
    const snapshot = await get(child(ref(db), 'notes'));
    if(snapshot.exists()) {
      const subjectIcon = { Chemistry:'⚗️', Physics:'⚡', 'Higher Math':'📐', ICT:'💻', Other:'📦' };
      tbody.innerHTML = Object.entries(snapshot.val()).map(([key, n]) => {
        const lvl  = n.level || 'All';
        const subj = n.subject || 'Other';
        const grp  = n.group || 'All';
        const levelColor = lvl === 'SSC' ? 'var(--green-text)' : lvl === 'HSC' ? 'var(--gold-text)' : lvl === 'University' ? 'var(--purple-text)' : 'var(--text-muted)';
        const safeTitle = (n.title || '').replace(/'/g, "\\'");
        return `
          <tr>
            <td style="font-weight:600;" id="note-title-cell-${key}">${n.title}</td>
            <td style="font-size:13px; font-weight:600;">${subjectIcon[subj]||'📦'} ${subj}</td>
            <td style="font-size:12px; color:var(--accent); font-weight:600;">${grp}</td>
            <td><span style="font-size:11px; font-weight:700; padding:3px 9px; border-radius:12px; background:rgba(0,0,0,0.06); color:${levelColor};">${lvl}</span></td>
            <td style="font-size:12px; max-width:160px;" title="${escapeHtml(n.path)}">
              <button class="btn-sm note-open-btn" style="cursor:pointer; max-width:150px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; display:block;" data-path="${escapeHtml(n.path)}" data-title="${escapeHtml(n.title)}">🔗 ${escapeHtml(n.path)}</button>
            </td>
            <td style="display:flex; gap:5px; flex-wrap:wrap;">
              <button class="btn-sm" style="background:rgba(99,102,241,0.1);border-color:rgba(99,102,241,0.3);color:var(--accent);" onclick="editNoteTitle('${key}','${safeTitle}')">✏️ Title</button>
              <button class="btn-sm" style="background:rgba(245,158,11,0.1);border-color:rgba(245,158,11,0.3);color:var(--gold-text);" onclick="editNoteSubject('${key}','${subj}')">📚 Subject</button>
              <button class="btn-sm" style="background:rgba(16,185,129,0.1);border-color:rgba(16,185,129,0.3);color:var(--green-text);" onclick="editNoteGroup('${key}','${grp}')">👥 Group</button>
              <button class="btn-sm" style="background:rgba(139,92,246,0.1);border-color:rgba(139,92,246,0.3);color:var(--purple-text);" onclick="editNoteLevel('${key}','${lvl}')">🎓 Level</button>
              <button class="btn-sm" style="background:rgba(239,68,68,0.1);border-color:rgba(239,68,68,0.3);color:var(--red-text);" onclick="deleteEntry('notes/${key}', loadAdminNotesPreview); allNotesCache=[];">Delete</button>
            </td>
          </tr>
        `;
      }).join('');
      tbody.querySelectorAll('.note-open-btn').forEach(btn => {
        btn.addEventListener('click', () => previewNote(btn.dataset.path, btn.dataset.title));
      });
    } else {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:20px;">No notes published yet.</td></tr>`;
    }
  }
  window.loadAdminNotesPreview = loadAdminNotesPreview;

  window.editNoteTitle = async (key, currentTitle) => {
    const newTitle = prompt('Edit note title:', currentTitle);
    if(newTitle === null) return;
    const trimmed = newTitle.trim();
    if(!trimmed) return alert('Title cannot be empty!');
    await update(ref(db), { [`/notes/${key}/title`]: trimmed });
    loadAdminNotesPreview();
  };

  window.editNoteLevel = async (key, current) => {
    const levels  = ['All', 'SSC', 'HSC', 'University'];
    const options = levels.map(v => ({ value: v, label: v }));
    openQuickSelect('🎓 Change Note Level', options, current || 'All', async (selected) => {
      await update(ref(db), { [`/notes/${key}/level`]: selected });
      loadAdminNotesPreview();
      allNotesCache = [];
    });
  };

  window.editNoteSubject = async (key, current) => {
    const subjects = ['Chemistry', 'Physics', 'Higher Math', 'ICT', 'Other'];
    const icons    = ['⚗️', '⚡', '📐', '💻', '📦'];
    const options  = subjects.map((s, i) => ({ value: s, label: `${icons[i]} ${s}` }));
    openQuickSelect('📚 Change Note Subject', options, current, async (selected) => {
      await update(ref(db), { [`/notes/${key}/subject`]: selected });
      loadAdminNotesPreview();
      allNotesCache = [];
    });
  };

  window.editNoteGroup = async (key, current) => {
    const groups  = ['All', 'Science', 'Science with Higher Math', 'Humanities', 'Commerce', 'Other'];
    const icons   = ['🌐', '🔬', '📐', '📚', '💼', '📦'];
    const options = groups.map((g, i) => ({ value: g, label: `${icons[i]} ${g}` }));
    openQuickSelect('👥 Change Note Group', options, current || 'All', async (selected) => {
      await update(ref(db), { [`/notes/${key}/group`]: selected });
      loadAdminNotesPreview();
      allNotesCache = [];
    });
  };

  let allNotesCache = [];

  // Group visibility rule: 'Science with Higher Math' students can also see plain 'Science' group notes,
  // since their syllabus is a superset of Science. All other groups only see their own group + 'All'.
  function canViewNoteGroup(studentGroup, noteGroup) {
    noteGroup = noteGroup || 'All';
    if(noteGroup === 'All' || !studentGroup) return true;
    if(noteGroup === studentGroup) return true;
    if(studentGroup === 'Science with Higher Math' && noteGroup === 'Science') return true;
    return false;
  }

  async function loadStudentNotes() {
    const tbody = document.getElementById('notes-table-body');
    const countBadge = document.getElementById('notes-count-badge');
    const noResult = document.getElementById('notes-no-result');
    const searchInput = document.getElementById('notes-search-input');
    const levelFilter = document.getElementById('notes-level-filter');
    if(searchInput) searchInput.value = '';
    if(noResult) noResult.style.display = 'none';

    // Hide level filter for non-admin students; they only see their own level
    const studentLevel = currentSession.level || null;
    const isAdmin = currentSession.role === 'admin';
    if(levelFilter) {
      if(isAdmin) {
        levelFilter.style.display = '';
        levelFilter.value = 'all';
      } else {
        levelFilter.style.display = 'none';
        levelFilter.value = 'all';
      }
    }

    // Students don't need to see the internal Group/Level columns — just the notes
    const thGroup = document.getElementById('notes-th-group');
    const thLevel = document.getElementById('notes-th-level');
    if(thGroup) thGroup.style.display = isAdmin ? '' : 'none';
    if(thLevel) thLevel.style.display = isAdmin ? '' : 'none';

    const snapshot = await get(child(ref(db), 'notes'));
    if(snapshot.exists()) {
      allNotesCache = Object.entries(snapshot.val()).map(([k, v]) => ({ ...v, _key: k }));
      // For students, pre-filter to only their level + 'All' level notes, AND their group + 'All' group notes
      const studentGroup = currentSession.group || null;
      const viewable = isAdmin ? allNotesCache : allNotesCache.filter(n => {
        const noteLevel = n.level || 'All';
        const levelOk = noteLevel === 'All' || noteLevel === studentLevel;
        return levelOk && canViewNoteGroup(studentGroup, n.group);
      });
      renderNotesRows(viewable);
    } else {
      allNotesCache = [];
      tbody.innerHTML = `<tr><td colspan="${isAdmin ? 5 : 3}" style="text-align:center; color:var(--text-muted); padding:24px;">No notes published yet.</td></tr>`;
      if(countBadge) countBadge.innerText = '0 notes';
    }
  }

  function renderNotesRows(notes) {
    const tbody = document.getElementById('notes-table-body');
    const countBadge = document.getElementById('notes-count-badge');
    const noResult = document.getElementById('notes-no-result');
    const tableWrap = document.getElementById('notes-table-wrap');
    const isAdmin = currentSession && currentSession.role === 'admin';
    if(countBadge) countBadge.innerText = notes.length + ' note' + (notes.length !== 1 ? 's' : '');
    const subjectIcon = { Chemistry:'⚗️', Physics:'⚡', 'Higher Math':'📐', ICT:'💻', Other:'📦' };
    if(notes.length === 0) {
      tbody.innerHTML = '';
      if(noResult) noResult.style.display = 'block';
      if(tableWrap) tableWrap.style.display = 'none';
    } else {
      if(noResult) noResult.style.display = 'none';
      if(tableWrap) tableWrap.style.display = '';
      tbody.innerHTML = notes.map(n => {
        const isUrl = n.path && n.path.startsWith('http');
        const lvl  = n.level || 'All';
        const subj = n.subject || 'Other';
        const grp  = n.group || 'All';
        const levelColor = lvl === 'SSC' ? 'var(--green-text)' : lvl === 'HSC' ? 'var(--gold-text)' : lvl === 'University' ? 'var(--purple-text)' : 'var(--text-muted)';
        const groupCell = isAdmin ? `<td style="font-size:12px; color:var(--accent); font-weight:600;">${escapeHtml(grp)}</td>` : '';
        const levelCell = isAdmin ? `<td><span style="font-size:11px; font-weight:700; padding:3px 9px; border-radius:12px; background:rgba(0,0,0,0.06); color:${levelColor};">${escapeHtml(lvl)}</span></td>` : '';
        return `
          <tr>
            <td style="font-weight:600;">${escapeHtml(n.title)}</td>
            <td style="font-size:13px; font-weight:600;">${subjectIcon[subj]||'📦'} ${escapeHtml(subj)}</td>
            ${groupCell}
            ${levelCell}
            <td>${isUrl ? `<button class="btn-sm note-open-btn" style="cursor:pointer;" data-path="${escapeHtml(n.path)}" data-title="${escapeHtml(n.title)}">🔗 Open</button>` : `<span style="color:var(--green-text); font-family:var(--mono); font-size:12px;">📄 ${escapeHtml(n.path)}</span>`}</td>
          </tr>
        `;
      }).join('');
      tbody.querySelectorAll('.note-open-btn').forEach(btn => {
        btn.addEventListener('click', () => previewNote(btn.dataset.path, btn.dataset.title));
      });
    }
  }

  window.filterStudentNotes = () => {
    const q    = (document.getElementById('notes-search-input')?.value || '').trim().toLowerCase();
    const lvl  = document.getElementById('notes-level-filter')?.value || 'all';
    const subj = document.getElementById('notes-subject-filter')?.value || 'all';
    const grp  = document.getElementById('notes-group-filter')?.value || 'all';
    const isAdmin = currentSession.role === 'admin';
    const studentLevel = currentSession.level || null;
    const studentGroup = currentSession.group || null;

    let filtered = allNotesCache;

    // Students see their level + 'All' and their group + 'All'
    if(!isAdmin) {
      filtered = filtered.filter(n => {
        const noteLevel = n.level || 'All';
        const levelOk = noteLevel === 'All' || !studentLevel || noteLevel === studentLevel;
        return levelOk && canViewNoteGroup(studentGroup, n.group);
      });
    } else {
      if(lvl !== 'all') filtered = filtered.filter(n => (n.level || 'All') === lvl || (n.level || '') === 'All');
    }

    if(grp  !== 'all') filtered = filtered.filter(n => (n.group || 'All') === grp);
    if(subj !== 'all') filtered = filtered.filter(n => (n.subject || 'Other') === subj);
    if(q)              filtered = filtered.filter(n => n.title && n.title.toLowerCase().includes(q));

    renderNotesRows(filtered);
  };

  window.changeStudentPassword = async () => {
    const current = document.getElementById('cp-current').value.trim();
    const newPass = document.getElementById('cp-new').value.trim();
    const confirm = document.getElementById('cp-confirm').value.trim();
    const resultDiv = document.getElementById('cp-result');

    const showMsg = (msg, ok) => {
      resultDiv.style.display = 'block';
      resultDiv.style.background = ok ? 'rgba(52,211,153,0.1)' : 'rgba(248,113,113,0.1)';
      resultDiv.style.border = ok ? '1px solid rgba(52,211,153,0.3)' : '1px solid rgba(248,113,113,0.3)';
      resultDiv.style.color = ok ? 'var(--green-text)' : 'var(--red-text)';
      resultDiv.innerHTML = msg;
    };

    if(!current || !newPass || !confirm) return showMsg('❌ Please fill in all fields.', false);
    if(newPass.length < 6) return showMsg('❌ New password must be at least 6 characters.', false);
    if(newPass !== confirm) return showMsg('❌ New passwords do not match.', false);

    const cu = auth.currentUser;
    if(!cu || !cu.email) return showMsg('❌ Please log out, log in again, and retry.', false);
    if(current === newPass) return showMsg('❌ New password must be different from the current one.', false);
    try {
      // Firebase asks for the current password again before a sensitive change.
      await cu.reauthenticateWithCredential(firebase.auth.EmailAuthProvider.credential(cu.email, current));
      await cu.updatePassword(newPass);
    } catch(authErr) {
      console.warn('Password change failed:', authErr);
      if(authErr.code === 'auth/wrong-password' || authErr.code === 'auth/invalid-credential') return showMsg('❌ Current password is incorrect.', false);
      if(authErr.code === 'auth/weak-password') return showMsg('❌ New password is too weak. Use at least 6 characters.', false);
      if(authErr.code === 'auth/too-many-requests') return showMsg('⏳ Too many attempts. Please wait a few minutes and try again.', false);
      return showMsg('❌ Could not change the password: ' + escapeHtml(authErr.code || authErr.message), false);
    }

    document.getElementById('cp-current').value = '';
    document.getElementById('cp-new').value = '';
    document.getElementById('cp-confirm').value = '';
    showMsg('✅ Password updated successfully!', true);
  };

  window.uploadPayment = async () => {
    const sId   = document.getElementById('pay-student-id').value.trim();
    const year  = document.getElementById('pay-year').value;
    const month = document.getElementById('pay-month').value;
    const status = document.getElementById('pay-status').value;
    const date  = document.getElementById('pay-date').value.trim() || "N/A";
    const amount = document.getElementById('pay-amount').value.trim() || "0";

    if(!sId) return alert("Student ID is required!");

    const key = `${year}_${month}`;
    await set(ref(db, `payments/${sId}/${key}`), { status, date, amount, year, month });
    alert(`Payment status updated for ${month} ${year}!`);
    document.getElementById('pay-amount').value = '';
    loadPaymentPreview();

    // Send email if status is Paid
    if(status === 'Paid') {
      await sendPaymentEmail(sId, month, year, amount, date);
    }
  };

  // ═══════════════════════════════════════════════════
  //  PAYMENT EMAIL NOTIFICATION
  // ═══════════════════════════════════════════════════
  async function sendPaymentEmail(sId, month, year, amount, date, forceResend = false) {
    const key = `${year}_${month}`;

    // Check if already sent
    if(!forceResend) {
      const sentSnap = await get(child(ref(db), `payEmailSent/${sId}/${key}`));
      if(sentSnap.exists()) return; // already sent, skip
    }

    const userSnap = await get(child(ref(db), `users/${sId}`));
    if(!userSnap.exists()) return;
    const student = userSnap.val();
    const studentName  = student.name  || `Student ${sId}`;
    const studentEmail = student.email || null;

    if(!studentEmail) {
      alert(`⚠️ Student ${sId} has no email address saved — cannot send email.`);
      return;
    }

    try {
      await window.emailjs.send('service_c500mo1', 'template_payment_confirm', {
        student_name: studentName,
        student_id:   sId,
        to_email:     studentEmail,
        month:        `${month} ${year}`,
        amount:       `৳${parseFloat(amount).toLocaleString('en-BD')}`,
        pay_date:     date,
      });
      // Mark as sent in Firebase
      await set(ref(db, `payEmailSent/${sId}/${key}`), {
        sentAt: new Date().toISOString(),
        email: studentEmail
      });
      console.log(`✅ Payment confirmation email sent to ${studentEmail}`);
    } catch(err) {
      console.error('Payment email error:', err);
      alert(`⚠️ Email failed: ${err.text || err.message || 'Unknown error'}`);
    }
  }

  window.sendPaymentEmail = sendPaymentEmail;

  // Admin manually resends email for a specific payment
  window.resendPaymentEmail = async (sId, key, month, year, amount, date) => {
    const confirmed = confirm(`Resend payment confirmation email for ${month} ${year}?`);
    if(!confirmed) return;
    await sendPaymentEmail(sId, month, year, amount, date, true);
    alert(`✅ Email resent for ${month} ${year}!`);
    loadPaymentPreview();
  };

  // ── Class dates chip state ──
  let classDatesSelected = [];

  window.addClassDate = () => {
    const picker = document.getElementById('class-date-picker');
    const val = picker.value;
    if(!val) return alert('Please pick a date!');
    const d = new Date(val);
    const formatted = `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`;
    if(classDatesSelected.includes(formatted)) return alert(`${formatted} already added!`);
    classDatesSelected.push(formatted);
    classDatesSelected.sort();
    picker.value = '';
    renderClassDateChips();
  };

  function renderClassDateChips() {
    const wrap = document.getElementById('class-dates-chips-wrap');
    const container = document.getElementById('class-dates-chips');
    const countEl = document.getElementById('class-dates-count');
    if(classDatesSelected.length === 0) { wrap.style.display = 'none'; return; }
    wrap.style.display = 'block';
    countEl.textContent = `(${classDatesSelected.length})`;
    container.innerHTML = classDatesSelected.map(d => `
      <span style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;background:rgba(99,102,241,0.1);border:1.5px solid rgba(99,102,241,0.2);border-radius:20px;font-size:13px;font-weight:600;color:var(--accent);">
        📅 ${d}
        <button onclick="removeClassDate('${d}')" style="background:none;border:none;cursor:pointer;color:var(--red-text);font-size:14px;padding:0;line-height:1;">×</button>
      </span>
    `).join('');
  }

  window.removeClassDate = (d) => {
    classDatesSelected = classDatesSelected.filter(x => x !== d);
    renderClassDateChips();
  };

  window.uploadClassDates = async () => {
    const sId   = document.getElementById('class-student-id').value.trim();
    const year  = document.getElementById('class-year').value;
    const month = document.getElementById('class-month').value;
    if(!sId) return alert('Student ID is required!');
    if(classDatesSelected.length === 0) return alert('Please add at least one class date using the date picker!');

    const key = `${year}_${month}`;
    // Save ONLY the chips (replaces that month's entry cleanly)
    const datesToSave = classDatesSelected.join(', ');
    await set(ref(db, `classDates/${sId}/${key}`), { dates: datesToSave, year, month });
    alert(`✅ Class dates saved for ${month} ${year}! (${classDatesSelected.length} classes)`);
    loadClassDatesPreview();
    await checkAndSendClassEmail(sId, year, month);
    await checkAndSetMonthDue(sId, year, month);
  };

  // ── Load existing dates for selected student+year+month into chips ──
  window.loadExistingMonthDates = async () => {
    const sId   = document.getElementById('class-student-id')?.value.trim() || '';
    const year  = document.getElementById('class-year')?.value || '';
    const month = document.getElementById('class-month')?.value || '';
    if(!sId || !year || !month) return;
    const key = `${year}_${month}`;
    const snap = await get(child(ref(db), `classDates/${sId}/${key}`));
    if(snap.exists()) {
      const rec = snap.val();
      const datesStr = typeof rec === 'string' ? rec : (rec.dates || '');
      classDatesSelected = datesStr
        ? datesStr.split(',').map(d => d.trim()).filter(d => d.length > 0)
        : [];
    } else {
      classDatesSelected = [];
    }
    renderClassDateChips();
  };

  // ── Load preview ──
  window.loadClassDatesPreview = async () => {
    const sId  = document.getElementById('class-student-id')?.value.trim() || '';
    const tbody = document.getElementById('admin-classdate-preview');
    const label = document.getElementById('classdate-preview-id');
    const emailBadge = document.getElementById('class-email-sent-badge');
    if(!tbody) return;
    if(!sId) { tbody.innerHTML = ''; if(label) label.innerText = ''; return; }
    if(label) label.innerText = `for ID: ${sId}`;

    const snap = await get(child(ref(db), `classDates/${sId}`));
    const saved = snap.exists() ? snap.val() : {};
    const emailSentSnapAll = await get(child(ref(db), `emailSent/${sId}`));
    const emailSentMap = emailSentSnapAll.exists() ? emailSentSnapAll.val() : {};
    const monthOrder = ["January","February","March","April","May","June","July","August","September","October","November","December"];

    const entries = Object.entries(saved).map(([key, val]) => {
      if(typeof val === 'string') return { key, year: '—', month: key, dates: val };
      const yr = val.year || (key.includes('_') ? key.split('_')[0] : '—');
      const mo = val.month || (key.includes('_') ? key.split('_')[1] : key);
      return { key, year: yr, month: mo, dates: val.dates || '' };
    }).sort((a,b) => b.year !== a.year ? (b.year||'').localeCompare(a.year||'') : monthOrder.indexOf(a.month) - monthOrder.indexOf(b.month));

    // Show email sent badge (for the currently selected month/year in the add-form)
    if(emailBadge) {
      const selYear = document.getElementById('class-year')?.value;
      const selMonth = document.getElementById('class-month')?.value;
      const emailSnap = await get(child(ref(db), `emailSent/${sId}/${selYear}_${selMonth}`));
      emailBadge.style.display = emailSnap.exists() ? 'inline' : 'none';
    }

    if(entries.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:16px;">No class date records for this student.</td></tr>`;
      return;
    }

    tbody.innerHTML = entries.map(e => {
      const cnt = e.dates && e.dates !== 'None Entered'
        ? e.dates.split(',').map(d=>d.trim()).filter(d=>d.length>0).length : 0;
      const safeDates = (e.dates||'').replace(/'/g, '&#39;');
      const emailedForThisMonth = !!emailSentMap[e.key];
      return `
        <tr>
          <td style="font-family:var(--mono); color:var(--purple-text); font-weight:700;">${e.year}</td>
          <td style="font-weight:600;">${e.month}</td>
          <td style="color:var(--gold-text); font-size:13px;">${e.dates}</td>
          <td style="font-family:var(--mono); color:var(--accent); font-weight:700;">${cnt}${emailedForThisMonth ? ' <span style="font-size:10px; color:var(--green-text); font-weight:700;">✓ emailed</span>' : ''}</td>
          <td style="display:flex; gap:5px; flex-wrap:wrap;">
            <button class="btn-sm" style="background:rgba(99,102,241,0.1);border-color:rgba(99,102,241,0.3);color:var(--accent);"
              onclick="openClassDateEditModal('${sId}','${e.key}','${e.year}','${e.month}','${safeDates}')">✏️ Edit</button>
            <button class="btn-sm" style="background:rgba(239,68,68,0.1);border-color:rgba(239,68,68,0.3);color:var(--red-text);"
              onclick="deleteEntry('classDates/${sId}/${e.key}', loadClassDatesPreview)">Delete</button>
          </td>
        </tr>
      `;
    }).join('');
  };

  // ── Count THAT month's classes and send an email every time a month reaches 12 ──
  async function checkAndSendClassEmail(sId, year, month) {
    const key = `${year}_${month}`;
    const [classSnap, userSnap] = await Promise.all([
      get(child(ref(db), `classDates/${sId}/${key}`)),
      get(child(ref(db), `users/${sId}`))
    ]);
    if(!classSnap.exists()) return;

    const rec = classSnap.val();
    const datesStr = typeof rec === 'string' ? rec : (rec.dates || '');
    const totalClasses = (datesStr && datesStr !== 'None Entered')
      ? datesStr.split(',').map(d => d.trim()).filter(d => d.length > 0).length
      : 0;

    const emailSentSnap = await get(child(ref(db), `emailSent/${sId}/${key}`));
    if(emailSentSnap.exists()) return; // Already sent for this specific month

    if(totalClasses >= 12) {
      const student = userSnap.exists() ? userSnap.val() : {};
      const studentName  = student.name  || `Student ${sId}`;
      const studentEmail = student.email || null;

      if(!studentEmail) {
        alert(`⚠️ ${studentName} has completed ${totalClasses} classes in ${month} ${year} but no email found in their profile!`);
        return;
      }
      try {
        await window.emailjs.send('service_c500mo1', 'template_96312d3', {
          student_name: studentName,
          student_id:   sId,
          to_email:     studentEmail,
          month, year,
          payment_month: `${month} ${year}`,
          total_classes: totalClasses
        });
        await set(ref(db, `emailSent/${sId}/${key}`), {
          sentAt: new Date().toISOString(),
          totalClasses,
          year, month,
          email: studentEmail
        });
        alert(`✅ 🎉 Email sent to ${studentName} (${studentEmail}) — ${totalClasses} classes completed in ${month} ${year}!`);
        // Refresh badge
        loadClassDatesPreview();
      } catch(err) {
        console.error('EmailJS error:', err);
        alert(`⚠️ Failed to send email. Error: ${err.text || err.message || 'Unknown'}`);
      }
    }
  }
  window.checkAndSendClassEmail = checkAndSendClassEmail;

  // ── Auto-mark THAT month's payment as "Due" once it reaches 12 classes ──
  async function checkAndSetMonthDue(sId, year, month) {
    const key = `${year}_${month}`;
    const classSnap = await get(child(ref(db), `classDates/${sId}/${key}`));
    if(!classSnap.exists()) return;
    const rec = classSnap.val();
    const datesStr = typeof rec === 'string' ? rec : (rec.dates || '');
    const count = (datesStr && datesStr !== 'None Entered')
      ? datesStr.split(',').map(d => d.trim()).filter(d => d.length > 0).length
      : 0;
    if(count < 12) return;

    const paySnap = await get(child(ref(db), `payments/${sId}/${key}`));
    const existing = paySnap.exists() ? paySnap.val() : null;
    if(existing && existing.status === 'Paid') return; // Never override an already-completed payment

    await set(ref(db, `payments/${sId}/${key}`), {
      status: 'Due',
      date: (existing && existing.date) || 'N/A',
      amount: (existing && existing.amount) || '0',
      year, month
    });

    // Refresh the on-screen payment preview if this student/month is currently open
    const payIdField = document.getElementById('pay-student-id');
    if(payIdField && payIdField.value.trim() === sId) loadPaymentPreview();
  }
  window.checkAndSetMonthDue = checkAndSetMonthDue;

  window.manualEmailCheck = async () => {
    const sId = document.getElementById('class-student-id').value.trim();
    const year = document.getElementById('class-year').value;
    const month = document.getElementById('class-month').value;
    if(!sId) return alert('Please select a student first!');
    const key = `${year}_${month}`;
    const emailSentSnap = await get(child(ref(db), `emailSent/${sId}/${key}`));
    if(emailSentSnap.exists()) {
      const data = emailSentSnap.val();
      const resend = confirm(`Email for ${month} ${year} already sent on ${data.sentAt?.slice(0,10)||'unknown date'}.\n\nDo you want to resend?`);
      if(!resend) return;
      await remove(ref(db, `emailSent/${sId}/${key}`));
    }
    await checkAndSendClassEmail(sId, year, month);
  };

  window.uploadHomework = async () => {
    const sId = document.getElementById('hw-student-id').value.trim();
    const code = document.getElementById('hw-code').value.trim();
    const desc = document.getElementById('hw-desc').value.trim();
    const deadline = document.getElementById('hw-deadline').value.trim();
    const fileInput = document.getElementById('hw-file');
    const file = fileInput && fileInput.files[0];

    if(!sId || !code || !desc || !deadline) return alert("All homework fields are mandatory, including Student ID!");

    const progress = document.getElementById('hw-upload-progress');
    let fileData = null;
    let fileName = null;

    if(file) {
      if(file.size > 2 * 1024 * 1024) return alert("File is too large! Max size is 2 MB.");
      progress.style.display = 'block';
      fileData = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = () => rej(new Error("File read failed"));
        r.readAsDataURL(file);
      });
      fileName = file.name;
      progress.style.display = 'none';
    }

    const entry = { code, desc, deadline };
    if(fileData) { entry.fileData = fileData; entry.fileName = fileName; }

    await set(ref(db, `homeworks/${sId}/` + Date.now()), entry);
    alert(`Homework successfully assigned to Student ID: ${sId}`);
    document.getElementById('hw-code').value = '';
    document.getElementById('hw-desc').value = '';
    document.getElementById('hw-deadline').value = '';
    if(fileInput) fileInput.value = '';
    loadHomeworkPreview();
  };

  // ── Dynamic GPA Calculator ──
  let gpaCourseCount = 0;

  function initGPACalculator() {
    const container = document.getElementById('gpa-courses-container');
    if(container && container.children.length === 0) {
      addCourseRow(false);
      addCourseRow(false);
      addCourseRow(false);
    }
  }

  window.addCourseRow = (isOptional) => {
    gpaCourseCount++;
    const id = gpaCourseCount;
    const container = document.getElementById('gpa-courses-container');
    const row = document.createElement('div');
    row.className = 'gpa-course-row';
    row.id = `gpa-row-${id}`;
    row.dataset.optional = isOptional;
    row.style.cssText = 'border:1px solid var(--border); border-radius:var(--radius-sm); padding:12px 14px; margin-bottom:12px; background:#fbfbfd;';
    row.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-end; gap:10px; margin-bottom:10px;">
        <div class="form-group" style="margin-bottom:0; flex:1;">
          <label>Subject Name ${isOptional ? '<span style="color:var(--purple-text); font-size:10px;">OPTIONAL</span>' : ''}</label>
          <input type="text" class="gpa-subject-input" placeholder="${isOptional ? 'Optional subject...' : 'e.g. Physics / Bangla'}">
        </div>
        <button onclick="removeCourseRow(${id})" style="padding:10px 12px; background:rgba(248,113,113,0.1); border:1px solid rgba(248,113,113,0.3); color:var(--red-text); border-radius:var(--radius-sm); cursor:pointer; font-size:16px; flex-shrink:0; height:42px;">✕</button>
      </div>
      <label style="display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-dim); margin-bottom:10px; cursor:pointer;">
        <input type="checkbox" class="gpa-haspapers-input" onchange="toggleGpaPapers(${id})">
        Has 1st &amp; 2nd Paper <span style="color:var(--text-muted); font-weight:400;">(marks will be combined into one subject)</span>
      </label>
      <div class="gpa-paper-label" style="display:none; font-size:11px; font-weight:700; color:var(--accent); margin-bottom:4px;">1st Paper</div>
      <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px;">
        <div class="form-group" style="margin-bottom:0;">
          <label style="font-size:10px;">MCQ</label>
          <input type="number" min="0" step="0.01" placeholder="0" style="text-align:center; padding:8px;" class="gpa-mcq-input-p1" oninput="updateGpaRowDisplay(${id})">
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <label style="font-size:10px;">CQ</label>
          <input type="number" min="0" step="0.01" placeholder="0" style="text-align:center; padding:8px;" class="gpa-cq-input-p1" oninput="updateGpaRowDisplay(${id})">
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <label style="font-size:10px;">Practical</label>
          <input type="number" min="0" step="0.01" placeholder="0" style="text-align:center; padding:8px;" class="gpa-practical-input-p1" oninput="updateGpaRowDisplay(${id})">
        </div>
      </div>
      <div class="gpa-paper2-wrap" style="display:none; margin-top:10px; padding-top:10px; border-top:1px dashed var(--border);">
        <div style="font-size:11px; font-weight:700; color:var(--accent); margin-bottom:4px;">2nd Paper</div>
        <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px;">
          <div class="form-group" style="margin-bottom:0;">
            <label style="font-size:10px;">MCQ</label>
            <input type="number" min="0" step="0.01" placeholder="0" style="text-align:center; padding:8px;" class="gpa-mcq-input-p2" oninput="updateGpaRowDisplay(${id})">
          </div>
          <div class="form-group" style="margin-bottom:0;">
            <label style="font-size:10px;">CQ</label>
            <input type="number" min="0" step="0.01" placeholder="0" style="text-align:center; padding:8px;" class="gpa-cq-input-p2" oninput="updateGpaRowDisplay(${id})">
          </div>
          <div class="form-group" style="margin-bottom:0;">
            <label style="font-size:10px;">Practical</label>
            <input type="number" min="0" step="0.01" placeholder="0" style="text-align:center; padding:8px;" class="gpa-practical-input-p2" oninput="updateGpaRowDisplay(${id})">
          </div>
        </div>
      </div>
      <div id="gpa-row-result-${id}" style="font-size:12px; color:var(--text-muted); margin-top:8px; min-height:16px;"></div>
    `;
    container.appendChild(row);
  };

  window.toggleGpaPapers = (id) => {
    const row = document.getElementById(`gpa-row-${id}`);
    if(!row) return;
    const checked = row.querySelector('.gpa-haspapers-input').checked;
    row.querySelector('.gpa-paper2-wrap').style.display = checked ? 'block' : 'none';
    row.querySelector('.gpa-paper-label').style.display = checked ? 'block' : 'none';
    updateGpaRowDisplay(id);
  };

  // Reads one paper's MCQ/CQ/Practical inputs from a row
  function readPaperSet(row, suffix) {
    const mcqVal = row.querySelector(`.gpa-mcq-input${suffix}`).value.trim();
    const cqVal = row.querySelector(`.gpa-cq-input${suffix}`).value.trim();
    const pracVal = row.querySelector(`.gpa-practical-input${suffix}`).value.trim();
    const mcq = parseFloat(mcqVal) || 0;
    const cq = parseFloat(cqVal) || 0;
    const practical = parseFloat(pracVal) || 0;
    return {
      mcq, cq, practical,
      hasMcq: mcqVal !== '', hasPractical: pracVal !== '',
      anyEntered: mcqVal !== '' || cqVal !== '' || pracVal !== '',
      sum: mcq + cq + practical
    };
  }

  // Reads a full subject row (single-paper or combined 1st+2nd paper) and returns
  // total marks, the scale it's out of (100 or 200), and whether it fails on components.
  function readRowTotalMarks(row) {
    const hasPapers = row.querySelector('.gpa-haspapers-input')?.checked || false;
    const p1 = readPaperSet(row, '-p1');

    if(!hasPapers) {
      if(!p1.anyEntered) return { total: null };
      return {
        total: p1.sum, maxTotal: 100,
        mcq: p1.mcq, cq: p1.cq, practical: p1.practical,
        paper1: p1,
        componentFailed: checkComponentFail(p1.mcq, p1.cq, p1.hasPractical, p1.hasMcq),
        hasPapers: false
      };
    }

    const p2 = readPaperSet(row, '-p2');
    if(!p1.anyEntered && !p2.anyEntered) return { total: null };
    // Combine both papers' MCQ together and both papers' CQ together, then check
    // pass/fail once against the combined totals (not per-paper separately).
    const combinedMcq = p1.mcq + p2.mcq;
    const combinedCq = p1.cq + p2.cq;
    const combinedHasPractical = p1.hasPractical || p2.hasPractical;
    const combinedHasMcq = p1.hasMcq || p2.hasMcq;
    return {
      total: p1.sum + p2.sum, maxTotal: 200,
      mcq: combinedMcq, cq: combinedCq, practical: p1.practical + p2.practical,
      paper1: p1, paper2: p2,
      componentFailed: checkComponentFail(combinedMcq, combinedCq, combinedHasPractical, combinedHasMcq),
      hasPapers: true
    };
  }


  // Pass thresholds shift depending on whether the subject has a practical component.
  // Without practical: MCQ pass ≥ 9, CQ pass ≥ 23. With practical: MCQ pass ≥ 8, CQ pass ≥ 16.
  // Failing either component fails the subject outright, regardless of total marks.
  // If MCQ wasn't entered at all (subject has no MCQ portion), only CQ is checked.
  function checkComponentFail(mcq, cq, hasPractical, hasMcq) {
    const mcqPass = hasPractical ? 8 : 9;
    const cqPass = hasPractical ? 16 : 23;
    const mcqFailed = hasMcq && mcq < mcqPass;
    return mcqFailed || cq < cqPass;
  }

  // Builds the small "MCQ x • CQ y • Prac z" line under a subject's marks in any
  // result table, showing both papers separately when 1st & 2nd Paper were combined.
  function marksBreakdownLine(s) {
    if(s.hasPapers && s.paper1 && s.paper2) {
      return `<span style="font-size:10px; color:var(--text-muted); font-weight:400;">1st: MCQ ${escapeHtml(s.paper1.mcq)} • CQ ${escapeHtml(s.paper1.cq)} • Prac ${escapeHtml(s.paper1.practical)}<br>2nd: MCQ ${escapeHtml(s.paper2.mcq)} • CQ ${escapeHtml(s.paper2.cq)} • Prac ${escapeHtml(s.paper2.practical)}</span>`;
    }
    if(s.mcq !== undefined) {
      return `<span style="font-size:10px; color:var(--text-muted); font-weight:400;">MCQ ${escapeHtml(s.mcq)} • CQ ${escapeHtml(s.cq)} • Prac ${escapeHtml(s.practical)}</span>`;
    }
    return '';
  }

  window.updateGpaRowDisplay = (id) => {
    const row = document.getElementById(`gpa-row-${id}`);
    const resultEl = document.getElementById(`gpa-row-result-${id}`);
    if(!row || !resultEl) return;
    const r = readRowTotalMarks(row);
    if(r.total === null) { resultEl.innerHTML = ''; return; }
    if(r.total < 0 || r.total > r.maxTotal) {
      resultEl.innerHTML = `<span style="color:var(--red-text);">Total (${r.total.toFixed(2)}) must be between 0–${r.maxTotal}</span>`;
      return;
    }
    const percentage = (r.total / r.maxTotal) * 100;
    let { gpa, grade } = marksToGpaGrade(percentage);
    const isOptional = row.dataset.optional === 'true';
    const totalLine = `Total: <strong style="color:var(--text-dim);">${r.total.toFixed(2)}${r.hasPapers ? ' / 200' : ''}</strong> &nbsp;•&nbsp; `;

    if(r.componentFailed) {
      gpa = 0; grade = 'F';
      let reason;
      if(r.hasPapers) {
        const hasPractical = r.paper1.hasPractical || r.paper2.hasPractical;
        const hasMcq = r.paper1.hasMcq || r.paper2.hasMcq;
        const mcqPass = hasPractical ? 8 : 9, cqPass = hasPractical ? 16 : 23;
        reason = (hasMcq && r.mcq < mcqPass) ? `Combined MCQ (1st+2nd) below ${mcqPass}` : `Combined CQ (1st+2nd) below ${cqPass}`;
      } else {
        const mp = r.paper1.hasPractical ? 8 : 9, cp = r.paper1.hasPractical ? 16 : 23;
        reason = (r.paper1.hasMcq && r.paper1.mcq < mp) ? `MCQ below ${mp}` : `CQ below ${cp}`;
      }
      resultEl.innerHTML = totalLine + `Grade: <strong style="color:var(--red-text);">F</strong> &nbsp;•&nbsp; Point: <strong style="color:var(--red-text);">0.00</strong> &nbsp;•&nbsp; <span style="color:var(--red-text);">⚠️ Failed — ${reason}</span>`;
      return;
    }

    if(isOptional) {
      const bonus = Math.max(0, gpa - 2);
      resultEl.innerHTML = totalLine + `Grade: <strong style="color:var(--accent);">${grade}</strong> &nbsp;•&nbsp; Point: <strong style="color:var(--green-text);">${gpa.toFixed(2)}</strong> &nbsp;•&nbsp; Bonus added: <strong style="color:var(--purple-text);">+${bonus.toFixed(2)}</strong>`;
    } else {
      resultEl.innerHTML = totalLine + `Grade: <strong style="color:var(--accent);">${grade}</strong> &nbsp;•&nbsp; Point: <strong style="color:var(--green-text);">${gpa.toFixed(2)}</strong>`;
    }
  };

  window.removeCourseRow = (id) => {
    const row = document.getElementById(`gpa-row-${id}`);
    if(row) row.remove();
  };

  let lastGpaCalculation = null; // holds the most recent successful calculation, for Save/Download

  // Derives an overall letter grade from the averaged GPA value (0-5 scale)
  function gpaValueToGrade(gpa) {
    if(gpa >= 5.00) return 'A+';
    if(gpa >= 4.00) return 'A';
    if(gpa >= 3.50) return 'A-';
    if(gpa >= 3.00) return 'B';
    if(gpa >= 2.00) return 'C';
    if(gpa >= 1.00) return 'D';
    return 'F';
  }

  window.calculateGPA = () => {
    const container = document.getElementById('gpa-courses-container');
    const rows = container.querySelectorAll('.gpa-course-row');
    let total = 0, mandatoryCount = 0;
    let subjects = [];
    let hasError = false;
    let hasFailedMandatory = false;

    rows.forEach(row => {
      const nameInput = row.querySelector('.gpa-subject-input');
      const name = nameInput.value.trim() || 'Subject';
      const isOptional = row.dataset.optional === 'true';
      const r = readRowTotalMarks(row);

      if(isOptional && r.total === null) return; // Skip empty optional subjects

      if(r.total === null) {
        if(!isOptional) { alert(`Please enter MCQ / CQ / Practical marks for "${name}"`); hasError = true; }
        return;
      }
      if(r.total < 0 || r.total > r.maxTotal) { alert(`Total marks (${r.total.toFixed(2)}) must be between 0 and ${r.maxTotal} for "${name}"`); hasError = true; return; }

      // Grade/point are normally derived from the percentage of the total (out of 100,
      // or out of 200 when 1st+2nd Paper are combined). For combined-paper subjects,
      // both papers' MCQ are summed together and checked once, and both papers' CQ
      // are summed together and checked once — not per-paper separately.
      const percentage = (r.total / r.maxTotal) * 100;
      let { gpa, grade } = marksToGpaGrade(percentage);
      if(r.componentFailed) { gpa = 0; grade = 'F'; }

      const subjectData = {
        name, marks: r.total, maxTotal: r.maxTotal, mcq: r.mcq, cq: r.cq, practical: r.practical,
        hasPapers: r.hasPapers, paper1: r.paper1, paper2: r.paper2 || null,
        grade, point: gpa, componentFailed: r.componentFailed
      };

      if(isOptional) {
        const bonus = Math.max(0, gpa - 2);
        total += bonus;
        subjects.push({ ...subjectData, isOptional: true, bonus });
      } else {
        total += gpa;
        mandatoryCount++;
        subjects.push({ ...subjectData, isOptional: false });
        if(grade === 'F') hasFailedMandatory = true;
      }
    });

    if(hasError) return;
    if(subjects.length === 0) return alert('Please add at least one subject with marks!');

    // Fail-override: failing any mandatory subject zeroes the overall result (standard SSC/HSC rule)
    let overallGpa = mandatoryCount > 0 ? Math.min(5, total / mandatoryCount) : 0;
    let overallGrade = gpaValueToGrade(overallGpa);
    if(hasFailedMandatory) { overallGpa = 0; overallGrade = 'F'; }

    const examType = document.getElementById('gpa-exam-type').value.trim();

    lastGpaCalculation = { examType, subjects, overallGpa, overallGrade, mandatoryCount, failed: hasFailedMandatory };

    document.getElementById('gpa-display').innerText = overallGpa.toFixed(2);
    const gradeEl = document.getElementById('gpa-grade-display');
    gradeEl.innerText = overallGrade;
    gradeEl.style.color = overallGrade === 'F' ? 'var(--red-text)' : 'var(--gold-text)';
    document.getElementById('gpa-result-examtype').innerText = examType ? `(${examType})` : '';
    document.getElementById('gpa-result-summary').style.display = 'block';
    document.getElementById('gpa-fail-notice').style.display = hasFailedMandatory ? 'block' : 'none';

    const sheetBody = document.getElementById('gpa-resultsheet-table');
    sheetBody.innerHTML = subjects.map(s => `
      <tr${s.grade === 'F' ? ' style="background:rgba(248,113,113,0.06);"' : ''}>
        <td style="font-weight:700;">${escapeHtml(s.name)}${s.isOptional ? ' <span style="color:var(--purple-text); font-size:10px;">(OPTIONAL, +' + s.bonus.toFixed(2) + ')</span>' : ''}${s.hasPapers ? ' <span style="color:var(--accent); font-size:10px;">(1st+2nd Paper)</span>' : ''}</td>
        <td style="font-family:var(--mono);">${s.marks.toFixed(2)}${s.hasPapers ? ' / 200' : ''}<br>${marksBreakdownLine(s)}</td>
        <td style="font-weight:700; color:${s.grade === 'F' ? 'var(--red-text)' : 'var(--accent)'};">${escapeHtml(s.grade)}${s.componentFailed ? '<br><span style="font-size:9px; color:var(--red-text); font-weight:600;">MCQ/CQ below pass mark</span>' : ''}</td>
        <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${s.point.toFixed(2)}</td>
      </tr>
    `).join('');
    document.getElementById('gpa-resultsheet-wrap').style.display = 'block';
  };

  // ── Save the calculated result sheet to the student's own account ──
  window.saveMyGpaResult = async () => {
    if(!currentSession || currentSession.role === 'admin') return; // safety: students only
    if(!lastGpaCalculation) return alert('Please click "Calculate GPA" first, then save.');

    const newRef = ref(db, `gpaCalculations/${currentSession.id}`).push();
    try {
      await set(newRef, {
        examType: lastGpaCalculation.examType || 'General',
        subjects: lastGpaCalculation.subjects,
        overallGpa: lastGpaCalculation.overallGpa,
        overallGrade: lastGpaCalculation.overallGrade,
        failed: !!lastGpaCalculation.failed,
        approved: false,
        savedAt: new Date().toISOString()
      });
    } catch(e) {
      console.warn('GPA save failed:', e);
      if(e && e.code === 'permission-denied') return alert('You can keep at most 30 saved GPA sheets. Please ask the admin to remove old ones.');
      return alert('❌ Could not save. Please try again.');
    }
    alert('✅ Saved to your account! An admin will review and approve it. (Saved sheets can only be removed by the admin.)');
    loadMySavedGpaSheets();
  };

  // ── List previously saved GPA sheets for the logged-in student ──
  window.loadMySavedGpaSheets = async () => {
    const tbody = document.getElementById('gpa-saved-sheets-table');
    if(!tbody || !currentSession) return;
    const snap = await get(child(ref(db), `gpaCalculations/${currentSession.id}`));
    if(!snap.exists()) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:16px;">No saved GPA sheets yet.</td></tr>`;
      return;
    }
    const sheets = Object.entries(snap.val()).map(([key, s]) => ({ key, ...s }))
      .filter(s => /^[A-Za-z0-9_-]+$/.test(s.key))
      .sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));
    await applyGpaApprovals(currentSession.id, sheets);
    window._myGpaSheetsCache = Object.fromEntries(sheets.map(s => [s.key, s]));
    tbody.innerHTML = sheets.map(s => {
      const subjectNames = (s.subjects || []).map(sub => escapeHtml(sub.name)).join(', ');
      const grade = s.overallGrade || gpaValueToGrade(parseFloat(s.overallGpa) || 0);
      const gradeColor = grade === 'F' ? 'var(--red-text)' : 'var(--accent)';
      const actionCell = s.approved
        ? `<span style="font-size:11px; font-weight:700; color:var(--green-text); background:rgba(52,211,153,0.1); padding:3px 9px; border-radius:20px; white-space:nowrap;">🔒 Approved</span>`
        : `<span style="font-size:11px; font-weight:700; color:var(--text-muted); white-space:nowrap;">⏳ Awaiting admin</span>`;
      return `
        <tr>
          <td style="font-weight:700;">${escapeHtml(s.examType || 'General')}</td>
          <td style="font-size:12px; color:var(--text-dim);">${subjectNames}</td>
          <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${parseFloat(s.overallGpa).toFixed(2)}</td>
          <td style="font-weight:700; color:${gradeColor};">${escapeHtml(grade)}</td>
          <td>${s.approved ? '<span style="font-size:11px; color:var(--green-text); font-weight:700;">✅ Approved</span>' : '<span style="font-size:11px; color:var(--gold-text); font-weight:700;">⏳ Pending</span>'}</td>
          <td style="display:flex; gap:5px; flex-wrap:wrap;">
            <button class="btn-sm" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);" onclick="viewSavedGpaSheet('${s.key}')">👁️ View</button>
            ${actionCell}
          </td>
        </tr>`;
    }).join('');
  };

  // ── Reload a saved sheet back into the main calculator display (view/re-download only) ──
  window.viewSavedGpaSheet = (key) => {
    const s = (window._myGpaSheetsCache || {})[key];
    if(!s) return;
    lastGpaCalculation = {
      examType: s.examType, subjects: s.subjects, overallGpa: parseFloat(s.overallGpa),
      overallGrade: s.overallGrade || gpaValueToGrade(parseFloat(s.overallGpa) || 0),
      failed: !!s.failed
    };
    document.getElementById('gpa-exam-type').value = s.examType || '';
    document.getElementById('gpa-display').innerText = parseFloat(s.overallGpa).toFixed(2);
    const gradeEl = document.getElementById('gpa-grade-display');
    gradeEl.innerText = lastGpaCalculation.overallGrade;
    gradeEl.style.color = lastGpaCalculation.overallGrade === 'F' ? 'var(--red-text)' : 'var(--gold-text)';
    document.getElementById('gpa-result-examtype').innerText = s.examType ? `(${s.examType})` : '';
    document.getElementById('gpa-result-summary').style.display = 'block';
    document.getElementById('gpa-fail-notice').style.display = s.failed ? 'block' : 'none';

    const sheetBody = document.getElementById('gpa-resultsheet-table');
    sheetBody.innerHTML = (s.subjects || []).map(sub => `
      <tr${sub.grade === 'F' ? ' style="background:rgba(248,113,113,0.06);"' : ''}>
        <td style="font-weight:700;">${escapeHtml(sub.name)}${sub.isOptional ? ' <span style="color:var(--purple-text); font-size:10px;">(OPTIONAL, +' + (sub.bonus || 0).toFixed(2) + ')</span>' : ''}${sub.hasPapers ? ' <span style="color:var(--accent); font-size:10px;">(1st+2nd Paper)</span>' : ''}</td>
        <td style="font-family:var(--mono);">${parseFloat(sub.marks).toFixed(2)}${sub.hasPapers ? ' / 200' : ''}<br>${marksBreakdownLine(sub)}</td>
        <td style="font-weight:700; color:${sub.grade === 'F' ? 'var(--red-text)' : 'var(--accent)'};">${escapeHtml(sub.grade)}</td>
        <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">${parseFloat(sub.point).toFixed(2)}</td>
      </tr>
    `).join('');
    document.getElementById('gpa-resultsheet-wrap').style.display = 'block';
    document.getElementById('gpa-result-summary').scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  window.deleteSavedGpaSheet = async () => {
    alert('Saved GPA sheets can only be removed by the admin. Please contact the academy.');
  };

  // ── Download the student's own GPA calculation result as an image ──
  window.downloadMyGpaResult = async () => {
    if(!currentSession || currentSession.role === 'admin') return; // safety: students only
    if(!lastGpaCalculation) {
      return alert('Please click "Calculate GPA" first, then download.');
    }
    if(!(await ensurePdfTools())) {
      return alert('Download tool failed to load. Please check your internet connection and try again.');
    }

    const { jsPDF } = window.jspdf;
    const { examType, subjects, overallGpa, overallGrade } = lastGpaCalculation;

    // Build a clean, offscreen printable version for the PDF.
    // The Marks column intentionally shows ONLY the total — no MCQ/CQ/Practical breakdown.
    const temp = document.createElement('div');
    temp.style.cssText = 'position:fixed; left:-9999px; top:0; width:700px; background:#ffffff; padding:32px; font-family:Segoe UI, Arial, sans-serif;';
    temp.innerHTML = `
      <div style="text-align:center; margin-bottom:20px;">
        <div style="font-size:22px; font-weight:800; color:#4f8ef7;">Skill Circle Academy</div>
        <div style="font-size:12px; color:#888; margin-top:3px;">GPA Calculation</div>
      </div>
      <table style="width:100%; border-collapse:collapse; font-size:13px; margin-bottom:20px; border:1px solid #e2e2e2;">
        <tbody>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; width:30%; border:1px solid #e2e2e2;">Student Name</td>
            <td style="padding:9px 12px; border:1px solid #e2e2e2;">${escapeHtml(currentSession.name)}</td>
          </tr>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; border:1px solid #e2e2e2;">Student ID</td>
            <td style="padding:9px 12px; font-family:'Courier New',monospace; border:1px solid #e2e2e2;">${escapeHtml(currentSession.id)}</td>
          </tr>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; border:1px solid #e2e2e2;">Exam Type</td>
            <td style="padding:9px 12px; border:1px solid #e2e2e2;">${escapeHtml(examType || 'General')}</td>
          </tr>
          <tr>
            <td style="padding:9px 12px; background:#f4f5fa; font-weight:700; color:#555; border:1px solid #e2e2e2;">Institution</td>
            <td style="padding:9px 12px; border:1px solid #e2e2e2;">${escapeHtml(currentSession.institution || 'Not Set')}</td>
          </tr>
        </tbody>
      </table>
      <div style="text-align:center; padding:18px; background:#f4f5fa; border-radius:10px; margin-bottom:20px;">
        <div style="display:flex; justify-content:center; gap:34px;">
          <div>
            <div style="font-size:32px; font-weight:800; color:#f0b429; font-family:'Courier New',monospace;">${overallGpa.toFixed(2)}</div>
            <div style="font-size:11px; color:#888; font-weight:600;">GPA</div>
          </div>
          <div>
            <div style="font-size:32px; font-weight:800; color:${overallGrade === 'F' ? '#f87171' : '#f0b429'}; font-family:'Courier New',monospace;">${escapeHtml(overallGrade)}</div>
            <div style="font-size:11px; color:#888; font-weight:600;">GRADE</div>
          </div>
        </div>
      </div>
      <table style="width:100%; border-collapse:collapse; font-size:13px;">
        <thead>
          <tr style="background:#f4f5fa;">
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Subject</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Marks</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">Grade</th>
            <th style="text-align:left; padding:10px; border-bottom:2px solid #e2e2e2;">GPA Point</th>
          </tr>
        </thead>
        <tbody>
          ${subjects.map(s => `
            <tr style="${s.grade === 'F' ? 'background:#fef2f2;' : ''}">
              <td style="padding:10px; border-bottom:1px solid #eee; font-weight:700;">${escapeHtml(s.name)}${s.isOptional ? ' <span style="color:#a78bfa; font-size:10px;">(Optional)</span>' : ''}${s.hasPapers ? ' <span style="color:#4f8ef7; font-size:10px;">(1st+2nd Paper)</span>' : ''}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-family:'Courier New',monospace;">${s.marks.toFixed(2)}${s.hasPapers ? ' / 200' : ''}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-weight:700; color:${s.grade === 'F' ? '#f87171' : '#4f8ef7'};">${escapeHtml(s.grade)}</td>
              <td style="padding:10px; border-bottom:1px solid #eee; font-family:'Courier New',monospace; color:#22c55e; font-weight:700;">${s.point.toFixed(2)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      <div style="text-align:center; margin-top:22px; font-size:10.5px; color:#999;">© 2026 Skill Circle Academy — Generated result, subject to admin approval</div>
    `;
    document.body.appendChild(temp);

    try {
      const canvas = await html2canvas(temp, { backgroundColor: '#ffffff', scale: 2 });
      const imgData = canvas.toDataURL('image/png');

      // A4 page (210mm × 297mm), image scaled to fit the page width with margins
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const margin = 10;
      const imgWidth = pageWidth - margin * 2;
      const imgHeight = (canvas.height * imgWidth) / canvas.width;
      pdf.addImage(imgData, 'PNG', margin, margin, imgWidth, imgHeight);
      pdf.save(`GPA_Result_${currentSession.id}.pdf`);
    } catch(e) {
      alert('Download failed. Please try again.');
    } finally {
      document.body.removeChild(temp);
    }
  };

  // ── Secret Key Management ──
  async function loadSecretKey() {
    const snap = await get(child(ref(db), 'config/registrationKey'));
    const display = document.getElementById('current-secret-display');
    if(display) display.innerText = snap.exists() ? snap.val() : '⚠️ No key set — registration is disabled';
    loadApprovedIds();
  }

  window.saveSecretKey = async () => {
    const val = document.getElementById('new-secret-key-input').value.trim();
    if(!val) return alert("Please enter a key!");
    await set(ref(db, 'config/registrationKey'), val);
    document.getElementById('new-secret-key-input').value = '';
    alert(`✅ Registration key updated to: ${val}`);
    loadSecretKey();
  };

  window.generateRandomKey = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let key = 'SKA-';
    for(let i = 0; i < 4; i++) key += chars[Math.floor(Math.random() * chars.length)];
    key += '-';
    for(let i = 0; i < 4; i++) key += chars[Math.floor(Math.random() * chars.length)];
    document.getElementById('new-secret-key-input').value = key;
  };

  // ── Approved Student IDs Management ──
  async function loadApprovedIds() {
    const snap = await get(child(ref(db), 'config/approvedIds'));
    const list = document.getElementById('approved-ids-list');
    if(!list) return;
    const ids = snap.exists() ? Object.keys(snap.val()) : [];
    if(ids.length === 0) {
      list.innerHTML = '<span style="color:var(--text-muted); font-size:13px; padding:6px 0;">No approved IDs yet. Add IDs above.</span>';
    } else {
      list.innerHTML = ids.map(id => `
        <div style="display:inline-flex; align-items:center; gap:7px; background:rgba(79,142,247,0.1); border:1px solid rgba(79,142,247,0.25); border-radius:20px; padding:5px 12px; font-family:var(--mono); font-size:13px; font-weight:700; color:var(--accent);">
          ${id}
          <button onclick="removeApprovedId('${id}')" style="background:none; border:none; color:rgba(79,142,247,0.5); cursor:pointer; font-size:15px; line-height:1; padding:0; display:flex; align-items:center;" title="Remove">✕</button>
        </div>
      `).join('');
    }
  }

  window.addApprovedId = async () => {
    const val = document.getElementById('approved-id-input').value.trim();
    if(!val) return alert("Please enter a Student ID!");
    await set(ref(db, `config/approvedIds/${val}`), true);
    document.getElementById('approved-id-input').value = '';
    loadApprovedIds();
  };

  window.removeApprovedId = async (id) => {
    await remove(ref(db, `config/approvedIds/${id}`));
    loadApprovedIds();
  };

  async function loadProfileData() {
    document.getElementById('p-name').innerText = currentSession.name;
    document.getElementById('p-id').innerText = currentSession.id;
    document.getElementById('p-email').innerText = currentSession.email;
    const lvlEl = document.getElementById('p-level');
    if(lvlEl) lvlEl.innerText = currentSession.level || 'Not Set';
    const grpEl = document.getElementById('p-group');
    if(grpEl) grpEl.innerText = currentSession.group || 'Not Set';
    const snapshot = await get(child(ref(db), `users/${currentSession.id}`));
    const user = snapshot.exists() ? snapshot.val() : {};
    const avatarEl = document.getElementById('p-avatar');
    if(avatarEl) {
      if(user.profilePic) {
        avatarEl.innerHTML = `<img src="${escapeHtml(user.profilePic)}" alt="${escapeHtml(currentSession.name || '')}" style="width:100%; height:100%; object-fit:cover;">`;
      } else {
        const initials = currentSession.name ? currentSession.name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase() : '??';
        avatarEl.innerHTML = '';
        avatarEl.innerText = initials;
      }
    }
    const instEl = document.getElementById('p-institution');
    if(instEl) instEl.innerText = user.institution || 'Not Set';
    const sscEl = document.getElementById('p-ssc-result');
    if(sscEl) sscEl.innerText = user.sscResult || 'Not Set';
    const hscWrap = document.getElementById('p-hsc-result-wrap');
    if(hscWrap) {
      if((user.level || currentSession.level || '') === 'HSC') {
        hscWrap.style.display = '';
        const hscEl = document.getElementById('p-hsc-result');
        if(hscEl) hscEl.innerText = user.hscResult || 'Not Set';
      } else {
        hscWrap.style.display = 'none';
      }
    }
  }

  window.openEditModal = async (targetId = null) => {
    editingId = targetId || currentSession.id;
    const snapshot = await get(child(ref(db), `users/${editingId}`));
    if(snapshot.exists()) {
      const user = snapshot.val();
      document.getElementById('modal-title').innerText = targetId ? "Admin: Edit User" : "Edit My Profile";
      document.getElementById('edit-name').value = user.name;
      document.getElementById('edit-email').value = user.email;
      document.getElementById('edit-institution').value = user.institution || '';
      document.getElementById('edit-ssc-result').value = user.sscResult || '';
      const hscWrap = document.getElementById('edit-hsc-result-wrap');
      if((user.level || '') === 'HSC') {
        hscWrap.style.display = '';
        document.getElementById('edit-hsc-result').value = user.hscResult || '';
      } else {
        hscWrap.style.display = 'none';
        document.getElementById('edit-hsc-result').value = '';
      }
      document.getElementById('edit-modal').style.display = 'flex';
    }
  };

  window.saveProfile = async () => {
    const newName = document.getElementById('edit-name').value.trim();
    const newEmail = document.getElementById('edit-email').value.trim();
    const newInstitution = document.getElementById('edit-institution').value.trim();
    const newSscResult = document.getElementById('edit-ssc-result').value.trim();
    const hscVisible = document.getElementById('edit-hsc-result-wrap').style.display !== 'none';
    const newHscResult = hscVisible ? document.getElementById('edit-hsc-result').value.trim() : '';
    if(!newName || !newEmail) return alert("Fields cannot be empty!");
    if(!editingId) return alert("Something went wrong — no profile is selected to update. Please close this and try again.");

    // Changing your OWN email also changes your login email, so Firebase must verify the new address first.
    const emailChanged = editingId === currentSession.id
      && newEmail.toLowerCase() !== String(currentSession.email || '').toLowerCase();
    if(emailChanged) {
      try {
        const cu = auth.currentUser;
        if(!cu) return alert('Please log in again and retry.');
        await update(ref(db), { [`/loginMap/${editingId}/pendingEmail`]: newEmail });
        try {
          await cu.verifyBeforeUpdateEmail(newEmail);
        } catch(e2) {
          try { await update(ref(db), { [`/loginMap/${editingId}/pendingEmail`]: '' }); } catch(_) {}
          throw e2;
        }
      } catch(e) {
        console.error('Email change failed:', e);
        if(e.code === 'auth/requires-recent-login') return alert('For security, please log out, log in again, and then change your email.');
        if(e.code === 'auth/invalid-email') return alert('Please enter a valid email address.');
        if(e.code === 'auth/email-already-in-use') return alert('This email is already used by another account.');
        return alert(`❌ Could not start the email change: ${e.code || e.message}`);
      }
    }

    const updates = {};
    updates[`/users/${editingId}/name`] = newName;
    if(!emailChanged) updates[`/users/${editingId}/email`] = newEmail;   // own email changes are saved after verification
    updates[`/users/${editingId}/institution`] = newInstitution;
    updates[`/users/${editingId}/sscResult`] = newSscResult;
    if(hscVisible) updates[`/users/${editingId}/hscResult`] = newHscResult;

    try {
      await update(ref(db), updates);
      try { await update(ref(db), { [`/publicProfiles/${editingId}/name`]: newName }); }
      catch(e) { console.warn('publicProfiles name sync skipped:', e); }
      if(editingId === currentSession.id) {
        currentSession.name = newName;
        if(!emailChanged) currentSession.email = newEmail;
        localStorage.setItem('skillCircleSession', JSON.stringify(currentSession));
      }
      invalidateUsersCache();
      alert(emailChanged
        ? `✅ Profile updated.\n\nWe sent a verification link to ${newEmail}. Open it to confirm your new email. Your login ID and password stay the same.`
        : "✅ Profile updated successfully!");
      window.closeModal();
      if(currentSession.role === 'admin') renderUserTable(); else loadProfileData();
    } catch(err) {
      console.error('saveProfile failed:', err);
      alert(`❌ Update failed: ${err.message || err}\n\nThis is usually a Firebase permissions issue — check your Firestore Rules.`);
    }
  };

  // ── All Users Data Cache ──
  let allUsersCache = {};

  async function renderUserTable() {
    const idField = document.getElementById('new-student-id');
    if(idField && !idField.value) generateNewStudentId();
    const grid = document.getElementById('student-cards-grid');
    const noResult = document.getElementById('student-no-result');
    const countBadge = document.getElementById('user-count-badge');
    grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:24px; color:var(--text-muted); font-size:13px;">Loading students...</div>';
    const all = await fetchUsersData();
    if(!Object.keys(all).length) {
      grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:24px; color:var(--text-muted);">No users found.</div>';
      return;
    }
    // Exclude admin account from user list
    allUsersCache = Object.fromEntries(Object.entries(all).filter(([id, u]) => u.role !== 'admin' && id !== 'admin'));
    renderStudentCards(allUsersCache);
  }

  let currentStudentFilter = 'all';

  window.setStudentFilter = (filter) => {
    currentStudentFilter = filter;
    const btns = { all:'filter-btn-all', present:'filter-btn-present', former:'filter-btn-former' };
    Object.entries(btns).forEach(([k, id]) => {
      const btn = document.getElementById(id);
      if(!btn) return;
      if(k === filter) {
        btn.style.background = k === 'present' ? 'rgba(16,185,129,0.15)' : k === 'former' ? 'rgba(245,158,11,0.15)' : 'rgba(99,102,241,0.12)';
        btn.style.color = k === 'present' ? 'var(--green-text)' : k === 'former' ? 'var(--gold-text)' : 'var(--accent)';
        btn.style.borderColor = k === 'present' ? 'rgba(16,185,129,0.4)' : k === 'former' ? 'rgba(245,158,11,0.4)' : 'rgba(99,102,241,0.4)';
      } else {
        btn.style.background = 'transparent';
        btn.style.color = 'var(--text-muted)';
        btn.style.borderColor = 'rgba(0,0,0,0.1)';
      }
    });
    filterStudentCards();
  };

  function renderStudentCards(users) {
    const grid = document.getElementById('student-cards-grid');
    const noResult = document.getElementById('student-no-result');
    const countBadge = document.getElementById('user-count-badge');
    const keys = Object.keys(users).filter(id => users[id].role !== 'admin' && id !== 'admin');
    countBadge.innerText = keys.length + ' student' + (keys.length !== 1 ? 's' : '');
    if(keys.length === 0) {
      grid.innerHTML = ''; noResult.style.display = 'block'; return;
    }
    noResult.style.display = 'none';
    const avatarColors = [
      'linear-gradient(135deg,#4f8ef7,#22d3ee)',
      'linear-gradient(135deg,#a78bfa,#f472b6)',
      'linear-gradient(135deg,#34d399,#22d3ee)',
      'linear-gradient(135deg,#fbbf24,#f87171)',
      'linear-gradient(135deg,#f87171,#a78bfa)',
      'linear-gradient(135deg,#22d3ee,#34d399)',
    ];
    grid.innerHTML = keys.map((id, i) => {
      const u = users[id];
      const isFormer = (u.status || 'Present') === 'Former';
      const initials = u.name ? u.name.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase() : '??';
      const color = isFormer ? 'linear-gradient(135deg,#94a3b8,#64748b)' : avatarColors[i % avatarColors.length];
      // profile picture (Drive link or uploaded image); anything else falls back to the initials
      const pic = (typeof u.profilePic === 'string' && /^(https?:\/\/|data:image\/)/i.test(u.profilePic)) ? u.profilePic : '';
      const statusDot = isFormer
        ? `<div style="position:absolute; top:10px; right:10px; width:8px; height:8px; border-radius:50%; background:var(--gold);"></div>`
        : `<div style="position:absolute; top:10px; right:10px; width:8px; height:8px; border-radius:50%; background:var(--green);"></div>`;
      const statusBadge = isFormer
        ? `<div style="margin-top:5px; font-size:10px; font-weight:700; color:var(--gold-text); background:rgba(245,158,11,0.1); border:1px solid rgba(245,158,11,0.25); border-radius:12px; padding:2px 8px; display:inline-block;">🎓 Former</div>`
        : `<div style="margin-top:5px; font-size:10px; font-weight:700; color:var(--green-text); background:rgba(16,185,129,0.1); border:1px solid rgba(16,185,129,0.25); border-radius:12px; padding:2px 8px; display:inline-block;">✅ Present</div>`;
      return `
        <div data-uid="${escapeHtml(id)}" style="background:#fff; border:1.5px solid ${isFormer ? 'rgba(245,158,11,0.2)' : 'var(--border)'}; border-radius:var(--radius); padding:20px 16px; text-align:center; cursor:pointer; transition:all 0.18s; position:relative; opacity:${isFormer ? '0.82' : '1'};" onmouseover="this.style.borderColor='var(--accent)';this.style.transform='translateY(-2px)';this.style.boxShadow='0 6px 20px rgba(79,142,247,0.12)'" onmouseout="this.style.borderColor='${isFormer ? 'rgba(245,158,11,0.2)' : 'var(--border)'}';this.style.transform='';this.style.boxShadow=''">
          ${statusDot}
          <div class="sc-avatar" data-initials="${escapeHtml(initials)}" style="width:72px; height:72px; border-radius:50%; background:${color}; display:flex; align-items:center; justify-content:center; font-size:24px; font-weight:800; color:#fff; margin:0 auto 12px; overflow:hidden;">${pic ? `<img src="${escapeHtml(pic)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:100%; height:100%; object-fit:cover; object-position:center 20%; display:block;">` : escapeHtml(initials)}</div>
          <div style="font-weight:700; font-size:14px; margin-bottom:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(u.name)}</div>
          <div style="font-family:var(--mono); font-size:12px; color:var(--accent); margin-bottom:6px;">#${escapeHtml(id)}</div>
          ${statusBadge}
          ${u.level ? `<div style="margin-top:4px; font-size:10px; font-weight:700; color:var(--purple-text); background:rgba(167,139,250,0.1); border:1px solid rgba(167,139,250,0.2); border-radius:12px; padding:2px 8px; display:inline-block;">${escapeHtml(u.level)}</div>` : ''}
          ${u.group ? `<div style="margin-top:4px; font-size:10px; font-weight:600; color:var(--accent); background:rgba(99,102,241,0.07); border:1px solid rgba(99,102,241,0.18); border-radius:12px; padding:2px 8px; display:inline-block;">${escapeHtml(u.group)}</div>` : ''}
        </div>
      `;
    }).join('');

    grid.querySelectorAll('[data-uid]').forEach(el => el.addEventListener('click', () => openStudentProfile(el.dataset.uid)));
    // a photo that cannot be loaded (e.g. the Drive file is not shared) falls back to the initials
    grid.querySelectorAll('.sc-avatar img').forEach(img => img.addEventListener('error', () => {
      const box = img.parentElement; img.remove(); box.textContent = box.dataset.initials || '';
    }));
  }

  window.filterStudentCards = () => {
    const q = document.getElementById('user-search-input').value.trim().toLowerCase();
    let filtered = { ...allUsersCache };

    // Filter by status
    if(currentStudentFilter === 'present') {
      filtered = Object.fromEntries(Object.entries(filtered).filter(([, u]) => (u.status || 'Present') === 'Present'));
    } else if(currentStudentFilter === 'former') {
      filtered = Object.fromEntries(Object.entries(filtered).filter(([, u]) => (u.status || 'Present') === 'Former'));
    }

    // Filter by search
    if(q) {
      filtered = Object.fromEntries(Object.entries(filtered).filter(([id, u]) =>
        id.toLowerCase().includes(q) || (u.name && u.name.toLowerCase().includes(q))
      ));
    }
    renderStudentCards(filtered);
  };

  window.openStudentProfile = async (userId) => {
    const snap = await get(child(ref(db), `users/${userId}`));
    if(!snap.exists()) return;
    const u = snap.val();
    const initials = u.name ? u.name.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase() : '??';
    const avatarEl = document.getElementById('sp-avatar');
    if(u.profilePic) {
      avatarEl.innerHTML = `<img src="${escapeHtml(u.profilePic)}" alt="${escapeHtml(u.name || '')}" style="width:100%; height:100%; object-fit:cover;">`;
    } else {
      avatarEl.innerHTML = '';
      avatarEl.innerText = initials;
    }
    document.getElementById('sp-pic-drive-link').value = '';
    document.getElementById('sp-pic-file').value = '';
    document.getElementById('sp-name').innerText = u.name;
    document.getElementById('sp-id').innerText = userId;
    document.getElementById('sp-email').innerText = u.email;
    const spLevel = document.getElementById('sp-level');
    if(spLevel) spLevel.innerText = u.level || 'Not Set';
    const spGroup = document.getElementById('sp-group');
    if(spGroup) spGroup.innerText = u.group || 'Not Set';
    const spStatus = document.getElementById('sp-status');
    if(spStatus) {
      const isFormer = (u.status || 'Present') === 'Former';
      spStatus.innerText = isFormer ? '🎓 Former' : '✅ Present';
      spStatus.style.color = isFormer ? 'var(--gold-text)' : 'var(--green-text)';
    }
    // Password is hashed in the DB now — never display it, even the hash.
    document.getElementById('sp-fee').innerText = u.monthlyFee ? `৳${parseFloat(u.monthlyFee).toLocaleString('en-BD')}` : 'Not Set';
    document.getElementById('sp-phone').innerText = u.phone || 'Not Set';
    document.getElementById('sp-institution').innerText = u.institution || 'Not Set';
    document.getElementById('sp-ssc-result').innerText = u.sscResult || 'Not Set';
    const spHscWrap = document.getElementById('sp-hsc-result-wrap');
    if(spHscWrap) {
      if((u.level || '') === 'HSC') {
        spHscWrap.style.display = '';
        document.getElementById('sp-hsc-result').innerText = u.hscResult || 'Not Set';
      } else {
        spHscWrap.style.display = 'none';
      }
    }
    document.getElementById('sp-role-badge').innerHTML = `<span class="badge badge-${escapeHtml(u.role)}">${escapeHtml(String(u.role).toUpperCase())}</span>`;

    // Load stats
    const [resSnap, paySnap, hwSnap] = await Promise.all([
      get(child(ref(db), `results/${userId}`)),
      get(child(ref(db), `payments/${userId}`)),
      get(child(ref(db), `homeworks/${userId}`))
    ]);
    document.getElementById('sp-courses').innerText = resSnap.exists() ? Object.keys(resSnap.val()).length : 0;
    const paidMonths = paySnap.exists() ? Object.values(paySnap.val()).filter(p => p.status === 'Paid').length : 0;
    document.getElementById('sp-payments').innerText = paidMonths;
    document.getElementById('sp-homeworks').innerText = hwSnap.exists() ? Object.keys(hwSnap.val()).length : 0;

    // Wire buttons
    document.getElementById('sp-edit-btn').onclick = () => { closeStudentProfileModal(); openEditModal(userId); };
    document.getElementById('sp-delete-btn').style.display = userId === 'admin' ? 'none' : '';
    document.getElementById('sp-delete-btn').onclick = () => adminDeleteUser(userId);
    document.getElementById('sp-edit-level-btn').onclick = () => editStudentLevel(userId, u.level || '');
    document.getElementById('sp-edit-group-btn').onclick = () => editStudentGroup(userId, u.group || '');
    document.getElementById('sp-edit-status-btn').onclick = () => editStudentStatus(userId, u.status || 'Present');
    document.getElementById('sp-edit-fee-btn').onclick = () => editStudentFee(userId, u.monthlyFee || 0);
    document.getElementById('sp-edit-phone-btn').onclick = () => editStudentPhone(userId, u.phone || '');
    document.getElementById('sp-reset-pass-btn').onclick = () => adminResetStudentPassword(userId);
    document.getElementById('sp-save-pic-btn').onclick = () => saveStudentProfilePic(userId);

    const modal = document.getElementById('student-profile-modal');
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
  };

  window.closeStudentProfileModal = () => {
    document.getElementById('student-profile-modal').style.display = 'none';
    document.body.style.overflow = '';
  };

  // ── Generic click-to-select modal (used for Level / Group / Status) ──
  let __qsSelectedValue = null;
  window.openQuickSelect = (title, options, currentValue, onSave) => {
    // options: array of { value, label, color }
    document.getElementById('qs-title').innerText = title;
    __qsSelectedValue = currentValue;
    const optsWrap = document.getElementById('qs-options');
    const renderOptions = () => {
      optsWrap.innerHTML = options.map(opt => {
        const active = opt.value === __qsSelectedValue;
        return `<div data-qs-value="${opt.value}" style="padding:12px 14px; border-radius:12px; cursor:pointer; font-weight:700; font-size:14px; border:1.5px solid ${active ? 'var(--accent)' : 'var(--border)'}; background:${active ? 'rgba(99,102,241,0.1)' : '#fff'}; color:${active ? 'var(--accent)' : 'var(--text)'}; transition:all 0.15s; display:flex; align-items:center; justify-content:space-between;">
          <span>${opt.label}</span>${active ? '<span>✓</span>' : ''}
        </div>`;
      }).join('');
      optsWrap.querySelectorAll('[data-qs-value]').forEach(el => {
        el.onclick = () => { __qsSelectedValue = el.getAttribute('data-qs-value'); renderOptions(); };
      });
    };
    renderOptions();
    document.getElementById('qs-save-btn').onclick = () => {
      onSave(__qsSelectedValue);
      closeQuickSelectModal();
    };
    document.getElementById('quick-select-modal').style.display = 'flex';
    document.body.style.overflow = 'hidden';
  };

  window.closeQuickSelectModal = () => {
    document.getElementById('quick-select-modal').style.display = 'none';
    document.body.style.overflow = '';
  };

  window.editStudentLevel = async (userId, current) => {
    const levels = ['', 'SSC', 'HSC', 'University'];
    const labels = ['Not Set', 'SSC', 'HSC', 'University'];
    const options = levels.map((v, i) => ({ value: v, label: labels[i] }));
    openQuickSelect('🎓 Change Student Level', options, current || '', async (selected) => {
      await update(ref(db), { [`/users/${userId}/level`]: selected });
      invalidateUsersCache();
      const spLevel = document.getElementById('sp-level');
      if(spLevel) spLevel.innerText = labels[levels.indexOf(selected)];
      const spHscWrap = document.getElementById('sp-hsc-result-wrap');
      if(spHscWrap) {
        if(selected === 'HSC') {
          spHscWrap.style.display = '';
          const u = allUsersCache[userId] || {};
          document.getElementById('sp-hsc-result').innerText = u.hscResult || 'Not Set';
        } else {
          spHscWrap.style.display = 'none';
        }
      }
      if(allUsersCache[userId]) allUsersCache[userId].level = selected;
      renderStudentCards(allUsersCache);
    });
  };

  window.editStudentGroup = async (userId, current) => {
    const groups = ['', 'Science', 'Science with Higher Math', 'Humanities', 'Commerce', 'Other'];
    const labels = ['Not Set', '🔬 Science', '📐 Science with Higher Math', '📚 Humanities', '💼 Commerce', '📦 Other'];
    const options = groups.map((v, i) => ({ value: v, label: labels[i] }));
    openQuickSelect('👥 Change Student Group', options, current || '', async (selected) => {
      await update(ref(db), { [`/users/${userId}/group`]: selected });
      invalidateUsersCache();
      const spGroup = document.getElementById('sp-group');
      if(spGroup) spGroup.innerText = selected || 'Not Set';
      if(allUsersCache[userId]) allUsersCache[userId].group = selected;
      renderStudentCards(allUsersCache);
    });
  };

  window.editStudentStatus = async (userId, current) => {
    const statuses = ['Present', 'Former'];
    const labels = ['✅ Present Student', '🎓 Former Student'];
    const options = statuses.map((v, i) => ({ value: v, label: labels[i] }));
    openQuickSelect('🔄 Change Student Status', options, current === 'Former' ? 'Former' : 'Present', async (selected) => {
      await update(ref(db), { [`/users/${userId}/status`]: selected });
      invalidateUsersCache();
      const spStatus = document.getElementById('sp-status');
      if(spStatus) {
        const isFormer = selected === 'Former';
        spStatus.innerText = isFormer ? '🎓 Former' : '✅ Present';
        spStatus.style.color = isFormer ? 'var(--gold-text)' : 'var(--green-text)';
      }
      if(allUsersCache[userId]) allUsersCache[userId].status = selected;
      renderStudentCards(allUsersCache);
    });
  };

  window.editStudentPhone = async (userId, current) => {
    const input = prompt(`Enter phone number for this student:`, current || '');
    if(input === null) return; // cancelled
    const phone = input.trim();
    if(!phone) return alert("Phone number cannot be empty!");
    await update(ref(db), { [`/users/${userId}/phone`]: phone });
    invalidateUsersCache();
    const spPhone = document.getElementById('sp-phone');
    if(spPhone) spPhone.innerText = phone;
    if(allUsersCache[userId]) allUsersCache[userId].phone = phone;
  };

  window.editStudentFee = async (userId, current) => {
    const input = prompt(`Enter monthly tuition fee for this student (৳):`, current || '');
    if(input === null) return; // cancelled
    const fee = parseFloat(input);
    if(isNaN(fee) || fee < 0) return alert("Please enter a valid amount!");
    await update(ref(db), { [`/users/${userId}/monthlyFee`]: fee });
    invalidateUsersCache();
    const spFee = document.getElementById('sp-fee');
    if(spFee) spFee.innerText = `৳${fee.toLocaleString('en-BD')}`;
    if(allUsersCache[userId]) allUsersCache[userId].monthlyFee = fee;
    const summaryTab = document.getElementById('tab-admin-summary');
    if(typeof loadFinancialSummary === 'function' && summaryTab && !summaryTab.classList.contains('hidden')) {
      loadFinancialSummary();
    }
  };

  window.adminResetStudentPassword = async (userId) => {
    if(!confirm(`Send a password reset email to Student ID ${userId}?\n\nThe student opens the link and chooses a new password.`)) return;
    let email = null;
    try {
      const mapSnap = await get(child(ref(db), `loginMap/${userId}`));
      if(mapSnap.exists()) email = (mapSnap.val() || {}).email || null;
    } catch(_) {}
    if(!email) return alert('No login email found for this student.');
    try {
      await auth.sendPasswordResetEmail(email);
      alert(`✅ Password reset email sent to ${email}.`);
    } catch(e) {
      alert(`❌ Couldn't send the reset email: ${e.message}`);
    }
  };

  // ── Admin: set a student's profile picture — direct file upload OR a Google Drive link ──
  window.saveStudentProfilePic = async (userId) => {
    const fileInput = document.getElementById('sp-pic-file');
    const driveLink = document.getElementById('sp-pic-drive-link').value.trim();
    const file = fileInput && fileInput.files[0];

    if(!file && !driveLink) return alert('Please choose a file to upload, or paste a Google Drive link.');
    if(file && driveLink) return alert('Please use only one option — either a file upload OR a Drive link, not both.');

    let picUrl;
    if(file) {
      if(file.size > 500 * 1024) return alert('File is too large! Max size is 500 KB.');
      picUrl = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = () => rej(new Error('File read failed'));
        r.readAsDataURL(file);
      });
    } else {
      picUrl = getGoogleDriveImageUrl(driveLink);
    }

    await update(ref(db), { [`/users/${userId}/profilePic`]: picUrl });
    await update(ref(db), { [`/publicProfiles/${userId}/profilePic`]: picUrl });
    invalidateUsersCache();
    if(allUsersCache[userId]) allUsersCache[userId].profilePic = picUrl;

    const avatarEl = document.getElementById('sp-avatar');
    avatarEl.innerHTML = `<img src="${escapeHtml(picUrl)}" style="width:100%; height:100%; object-fit:cover;">`;
    fileInput.value = '';
    document.getElementById('sp-pic-drive-link').value = '';
    alert('✅ Profile picture saved!');
  };

  window.adminDeleteUser = async (userId) => {
    if(!confirm(`Delete student "${userId}"? This cannot be undone.`)) return;
    await remove(ref(db, `users/${userId}`));
    await remove(ref(db, `publicProfiles/${userId}`));
    await remove(ref(db, `loginMap/${userId}`));
    invalidateUsersCache();
    closeStudentProfileModal();
    delete allUsersCache[userId];
    renderStudentCards(allUsersCache);
    const badge = document.getElementById('user-count-badge');
    const keys = Object.keys(allUsersCache);
    badge.innerText = keys.length + ' student' + (keys.length !== 1 ? 's' : '');
    populateAllStudentDropdowns();
  };

  // ── Auto-generate the next available 6-digit Student ID for a batch ──
  // Format: 20 + YY(batch, 22-29) + NN(01-99 serial), e.g. batch 2024 → 202401, 202402, ...
  // ── Generic 6-digit ID generator: 20 + batch(22-29) + serial(01-99) ──
  async function generateStudentId(batchElId, idElId) {
    const batch = document.getElementById(batchElId).value; // e.g. "24"
    const idField = document.getElementById(idElId);
    idField.value = 'Generating...';
    const prefix = '20' + batch;
    let maxSerial = 0;
    if(idElId === 'signup-id') {
      // signed-out visitors: read the public per-batch counter (users cannot be listed before login)
      try {
        const c = await get(child(ref(db), `idCounters/${prefix}`));
        if(c.exists()) maxSerial = (c.val() || {}).n || 0;
      } catch(e) { console.warn('idCounters read failed:', e); }
    } else {
      const users = await fetchUsersData();
      Object.keys(users).forEach(uid => {
        if(uid.startsWith(prefix) && uid.length === 6) {
          const serial = parseInt(uid.slice(4), 10);
          if(!isNaN(serial) && serial > maxSerial) maxSerial = serial;
        }
      });
    }
    const nextSerial = maxSerial + 1;
    if(nextSerial > 99) {
      idField.value = '';
      alert(`❌ Batch 20${batch} is full (99 students max). Please choose a different batch year.`);
      return null;
    }
    const newId = prefix + String(nextSerial).padStart(2, '0');
    idField.value = newId;
    return newId;
  }

  window.generateNewStudentId = () => generateStudentId('new-student-batch', 'new-student-id');
  window.generateSignupId = () => generateStudentId('signup-batch', 'signup-id');

  // Creates a Firebase Auth account for a new student on a secondary app instance,
  // leaving the signed-in admin's session untouched.
  async function createStudentAuthAccount(email, pass) {
    let secondary;
    try { secondary = firebase.app('studentCreator'); }
    catch(_) { secondary = firebase.initializeApp(firebaseConfig, 'studentCreator'); }
    const secAuth = secondary.auth();
    const cred = await secAuth.createUserWithEmailAndPassword(email, pass);
    return {
      uid: cred.user.uid,
      // ok=false rolls the Auth account back; either way the secondary session is closed
      finish: async (ok) => {
        try { if(!ok) await cred.user.delete(); } catch(e) { console.warn('Auth rollback failed:', e); }
        try { await secAuth.signOut(); } catch(_) {}
      }
    };
  }

  // Admin only, run from the Console: gives every old student (profile without authUid) a real
  // Firebase Auth account with a random password, links it, then emails a password-reset link so the
  // student chooses their own password. Optional: adminMigrateLegacyAccounts(['202301']) to test on a few IDs.
  // adminMigrateLegacyAccounts(null, { sendEmail: false }) skips the email: each student gets a random
  // password that is printed once in a table in the Console, for you to hand to them.
  window.adminMigrateLegacyAccounts = async (onlyIds, opts = {}) => {
    const sendEmail = opts.sendEmail !== false;
    if(!currentSession || currentSession.role !== 'admin') return console.warn('Admin only.');
    const users = await fetchUsersData(true);
    const todo = Object.entries(users).filter(([id, u]) =>
      u && u.role !== 'admin' && id !== 'admin' && !u.authUid && u.email && (!onlyIds || onlyIds.includes(id)));
    if(!todo.length) return console.log('Nothing to migrate.');
    if(!confirm(sendEmail
      ? `Create login accounts for ${todo.length} student(s) and email each one a password-reset link?`
      : `Create login accounts for ${todo.length} student(s) with a random password each (no email)? The passwords are shown once in the Console.`)) return;
    const report = { created: [], alreadyHadAccount: [], failed: [] };
    const handout = [];
    const friendlyPassword = () => {   // 8 chars, no look-alike characters (0/O, 1/l/I)
      const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
      return Array.from(crypto.getRandomValues(new Uint8Array(8)), b => chars[b % chars.length]).join('');
    };
    for(const [id, u] of todo) {
      const email = String(u.email).trim();
      try {
        const tmp = sendEmail ? btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))) : friendlyPassword();
        const acct = await createStudentAuthAccount(email, tmp);
        try {
          await update(ref(db), { [`/users/${id}/authUid`]: acct.uid });
          await set(ref(db, `loginMap/${id}`), { email, authUid: acct.uid });
          await set(ref(db, `publicProfiles/${id}`), { name: u.name || id, profilePic: u.profilePic || '', authUid: acct.uid });
          await acct.finish(true);
        } catch(e) { await acct.finish(false); throw e; }
        if(sendEmail) await auth.sendPasswordResetEmail(email);
        else handout.push({ ID: id, Name: u.name || '', Email: email, Password: tmp });
        report.created.push(id);
      } catch(e) {
        if(e.code === 'auth/email-already-in-use') {
          // an Auth account with this email already exists: just send the reset link; first login links it
          try { await auth.sendPasswordResetEmail(email); report.alreadyHadAccount.push(id); }
          catch(e2) { report.failed.push([id, e2.code || e2.message]); }
        } else {
          report.failed.push([id, e.code || e.message]);
        }
      }
    }
    invalidateUsersCache();
    console.log('Legacy account migration finished:', report);
    if(handout.length) { console.log('Give each student their ID and password (shown only now):'); console.table(handout); }
    alert(`Done.\nCreated + email sent: ${report.created.length}\nAlready had an account (email sent): ${report.alreadyHadAccount.length}\nFailed: ${report.failed.length}\nDetails are in the Console (F12).`);
  };

  window.setAddStudentFormOpen = (open) => {
    const card = document.getElementById('add-student-card');
    if(!card) return;
    card.classList.toggle('collapsed', !open);
    const btn = document.getElementById('add-student-toggle');
    if(btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  window.toggleAddStudentForm = () => {
    const card = document.getElementById('add-student-card');
    window.setAddStudentFormOpen(card.classList.contains('collapsed'));
  };

  window.adminAddStudent = async () => {
    const name   = document.getElementById('new-student-name').value.trim();
    const id     = document.getElementById('new-student-id').value.trim();
    const phone  = document.getElementById('new-student-phone').value.trim();
    const email  = document.getElementById('new-student-email').value.trim();
    const pass   = document.getElementById('new-student-pass').value.trim();
    const role   = document.getElementById('new-student-role').value;
    const status = document.getElementById('new-student-status').value || 'Present';
    const level  = document.getElementById('new-student-level').value || '';
    const group  = document.getElementById('new-student-group').value || '';
    const institution = document.getElementById('new-student-institution').value.trim();
    const sscResult   = document.getElementById('new-student-ssc-result').value.trim();
    const hscResult   = level === 'HSC' ? document.getElementById('new-student-hsc-result').value.trim() : '';
    const monthlyFee  = parseFloat(document.getElementById('new-student-fee').value) || 0;

    if(!name || !id || id === 'Generating...' || !email || !pass) return alert("Please fill all fields — click the Batch dropdown to generate a Student ID first!");

    const snapshot = await get(child(ref(db), `users/${id}`));
    if(snapshot.exists()) return alert(`❌ ID "${id}" is already registered! Click the batch dropdown again to regenerate.`);

    if(pass.length < 6) return alert("Password must be at least 6 characters (a Firebase Authentication requirement).");

    // Create the student's Auth account on a SEPARATE Firebase app instance, so the
    // admin stays signed in (creating it on the main instance would sign the admin out).
    let acct;
    try {
      acct = await createStudentAuthAccount(email, pass);
    } catch(e) {
      console.error('Auth account creation failed:', e);
      if(e && e.code === 'auth/email-already-in-use')
        return alert("This email is already registered to another account. Please use a different email.");
      if(e && e.code === 'auth/weak-password')
        return alert("Password is too weak — use at least 6 characters.");
      return alert("Account creation failed: " + ((e && e.message) || e));
    }

    try {
      await set(ref(db, 'users/' + id), { name, email, phone, role, status, level, group, institution, sscResult, hscResult, monthlyFee, authUid: acct.uid });
      // Public login directory: student ID -> Auth email (never a password)
      await set(ref(db, `loginMap/${id}`), { email, authUid: acct.uid });
      await set(ref(db, `publicProfiles/${id}`), { name, profilePic: '', authUid: acct.uid });
      await bumpIdCounter(id);
      await acct.finish(true);
    } catch(e) {
      await acct.finish(false);   // don't leave an orphaned Auth account behind
      console.error('adminAddStudent write failed:', e);
      return alert("Couldn't save the student: " + ((e && e.message) || e));
    }
    invalidateUsersCache();

    alert(`✅ Account created for ${name} (ID: ${id})!`);
    window.setAddStudentFormOpen(false);   // tuck the form away again so the student list is in view
    document.getElementById('new-student-name').value = '';
    document.getElementById('new-student-id').value = '';
    document.getElementById('new-student-phone').value = '';
    document.getElementById('new-student-email').value = '';
    document.getElementById('new-student-pass').value = '';
    document.getElementById('new-student-institution').value = '';
    document.getElementById('new-student-ssc-result').value = '';
    document.getElementById('new-student-hsc-result').value = '';
    document.getElementById('new-student-fee').value = '';
    document.getElementById('new-student-hsc-result-wrap').style.display = 'none';
    generateNewStudentId(); // pre-fill the next ID for the same batch
    renderUserTable();
    populateAllStudentDropdowns();
  };

  window.uploadPdfFile = async () => {
    const displayName = document.getElementById('f-display-name').value.trim();
    const fileInput = document.getElementById('f-pdf-input');
    const file = fileInput && fileInput.files[0];
    const progress = document.getElementById('f-upload-progress');

    if(!displayName) return alert("Please enter a display name for the file!");
    if(!file) return alert("Please select a PDF file to upload!");
    if(file.size > 2 * 1024 * 1024) return alert("File too large! Max size is 2 MB.");

    progress.style.display = 'block';
    const fileData = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error("Read failed"));
      r.readAsDataURL(file);
    });
    progress.style.display = 'none';

    const key = Date.now();
    await set(ref(db, `files/${key}`), { name: displayName, fileData, fileName: file.name, type: 'pdf' });
    document.getElementById('f-display-name').value = '';
    fileInput.value = '';
    alert("✅ PDF uploaded successfully!");
    renderAdminFiles();
  };

  async function renderAdminFiles() {
    const snapshot = await get(child(ref(db), 'files'));
    const fileList = document.getElementById('admin-file-list');
    if(!fileList) return;
    if(snapshot.exists()) {
      fileList.innerHTML = Object.entries(snapshot.val()).map(([key, f]) => {
        const name = typeof f === 'object' ? f.name : f;
        const isFile = typeof f === 'object' && f.fileData;
        const downloadBtn = isFile
          ? `<a href="${f.fileData}" download="${f.fileName||name}" class="btn-sm" style="background:rgba(52,211,153,0.1);border-color:rgba(52,211,153,0.3);color:var(--green-text);">⬇️ Download</a>`
          : '';
        return `
          <div class="file-history-item" style="justify-content:space-between;">
            <span>📄 ${name}</span>
            <div style="display:flex;gap:6px;">${downloadBtn}
              <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" onclick="deleteEntry('files/${key}', renderAdminFiles)">Delete</button>
            </div>
          </div>
        `;
      }).join('');
    } else {
      fileList.innerHTML = `<span style="color:var(--text-muted); font-size:13px; padding:12px; display:block;">No files uploaded yet.</span>`;
    }
  }

  window.closeModal = () => { document.getElementById('edit-modal').style.display = 'none'; };

  // ── Payment Edit Modal ──
  window.openPaymentEditModal = (sId, key, year, month, date, status, amount) => {
    document.getElementById('ep-student-id').value = sId;
    document.getElementById('ep-old-key').value = key;
    document.getElementById('ep-year').value = year || '2026';
    const monthSel = document.getElementById('ep-month');
    for(let i = 0; i < monthSel.options.length; i++) {
      if(monthSel.options[i].value === month) { monthSel.selectedIndex = i; break; }
    }
    document.getElementById('ep-date').value = date;
    document.getElementById('ep-status').value = status;
    document.getElementById('ep-amount').value = amount || '';
    document.getElementById('edit-payment-modal').style.display = 'flex';
  };

  window.closePaymentEditModal = () => {
    document.getElementById('edit-payment-modal').style.display = 'none';
  };

  // ── Routine Edit Modal ──
  window.openRoutineEditModal = (sId, key, day, time, subject) => {
    document.getElementById('er-routine-student-id').value = sId;
    document.getElementById('er-routine-key').value = key;
    const daySel = document.getElementById('er-routine-day');
    for(let i = 0; i < daySel.options.length; i++) {
      if(daySel.options[i].value === day) { daySel.selectedIndex = i; break; }
    }
    document.getElementById('er-routine-time').value = time;
    document.getElementById('er-routine-subject').value = subject;
    document.getElementById('edit-routine-modal').style.display = 'flex';
  };

  window.closeRoutineEditModal = () => {
    document.getElementById('edit-routine-modal').style.display = 'none';
  };

  window.saveRoutineEdit = async () => {
    const sId = document.getElementById('er-routine-student-id').value;
    const key = document.getElementById('er-routine-key').value;
    const day = document.getElementById('er-routine-day').value;
    const time = document.getElementById('er-routine-time').value.trim();
    const subject = document.getElementById('er-routine-subject').value.trim();
    if(!time || !subject) return alert('Time and Subject are required!');
    await update(ref(db), { [`/routine/${sId}/${key}/day`]: day, [`/routine/${sId}/${key}/time`]: time, [`/routine/${sId}/${key}/subject`]: subject });
    closeRoutineEditModal();
    loadRoutinePreview();
    queueRoutineChange(sId, 'Updated', day, time, subject);
  };

  // ── Class Date Edit Modal ──
  window.openClassDateEditModal = (sId, key, year, month, dates) => {
    document.getElementById('ecd-student-id').value = sId;
    document.getElementById('ecd-old-key').value = key;
    document.getElementById('ecd-year').value = year || '2026';
    const monthSel = document.getElementById('ecd-month');
    for(let i = 0; i < monthSel.options.length; i++) {
      if(monthSel.options[i].value === month) { monthSel.selectedIndex = i; break; }
    }
    document.getElementById('ecd-dates').value = dates;
    document.getElementById('edit-classdate-modal').style.display = 'flex';
  };

  window.closeClassDateEditModal = () => {
    document.getElementById('edit-classdate-modal').style.display = 'none';
  };

  window.saveClassDateEdit = async () => {
    const sId     = document.getElementById('ecd-student-id').value;
    const oldKey  = document.getElementById('ecd-old-key').value;
    const year    = document.getElementById('ecd-year').value;
    const newMonth = document.getElementById('ecd-month').value;
    const dates   = document.getElementById('ecd-dates').value.trim();
    if(!dates) return alert('Please enter the class dates!');
    const newKey = `${year}_${newMonth}`;
    if(oldKey !== newKey) {
      await remove(ref(db, `classDates/${sId}/${oldKey}`));
    }
    await set(ref(db, `classDates/${sId}/${newKey}`), { dates, year, month: newMonth });
    closeClassDateEditModal();
    loadClassDatesPreview();
    // Re-check email after edit
    await checkAndSendClassEmail(sId, year, newMonth);
    await checkAndSetMonthDue(sId, year, newMonth);
  };

  window.savePaymentEdit = async () => {
    const sId      = document.getElementById('ep-student-id').value;
    const oldKey   = document.getElementById('ep-old-key').value;
    const year     = document.getElementById('ep-year').value;
    const newMonth = document.getElementById('ep-month').value;
    const date     = document.getElementById('ep-date').value.trim() || 'N/A';
    const status   = document.getElementById('ep-status').value;
    const amount   = document.getElementById('ep-amount').value.trim() || '0';

    const newKey = `${year}_${newMonth}`;
    if(oldKey !== newKey) {
      await remove(ref(db, `payments/${sId}/${oldKey}`));
    }
    await set(ref(db, `payments/${sId}/${newKey}`), { status, date, amount, year, month: newMonth });
    closePaymentEditModal();
    loadPaymentPreview();

    // Send email if status is Paid
    if(status === 'Paid') {
      await sendPaymentEmail(sId, newMonth, year, amount, date);
    }
  };

  // ── Payment Preview ──
  window.loadPaymentPreview = async () => {
    const sId = document.getElementById('pay-student-id').value.trim();
    const tbody = document.getElementById('admin-pay-preview');
    const label = document.getElementById('pay-preview-id');
    if(!sId) { tbody.innerHTML = ''; label.innerText = ''; return; }
    label.innerText = `for ID: ${sId}`;

    const [paymentsSnap, emailSentSnap] = await Promise.all([
      get(child(ref(db), `payments/${sId}`)),
      get(child(ref(db), `payEmailSent/${sId}`))
    ]);

    const savedPayments = paymentsSnap.exists() ? paymentsSnap.val() : {};
    const emailSentMap  = emailSentSnap.exists() ? emailSentSnap.val() : {};

    const entries = Object.entries(savedPayments).map(([key, rec]) => {
      const year  = rec.year  || (key.includes('_') ? key.split('_')[0] : '—');
      const month = rec.month || (key.includes('_') ? key.split('_')[1] : key);
      return { key, year, month, ...rec };
    });

    const monthOrder = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    entries.sort((a,b) => {
      if(b.year !== a.year) return (b.year||'').localeCompare(a.year||'');
      return monthOrder.indexOf(a.month) - monthOrder.indexOf(b.month);
    });

    if(entries.length > 0) {
      tbody.innerHTML = entries.map(rec => {
        const amt = rec.amount ? `৳ ${parseFloat(rec.amount).toLocaleString('en-BD')}` : '—';
        const isPaid = (rec.status||'').toLowerCase() === 'paid';
        const emailSent = emailSentMap[rec.key];

        let emailBtn = '';
        if(isPaid) {
          const safeMonth = (rec.month||'').replace(/'/g,'');
          const safeYear  = (rec.year ||'').replace(/'/g,'');
          const safeAmt   = (rec.amount||'0');
          const safeDate  = (rec.date  ||'N/A').replace(/'/g,'');
          if(emailSent) {
            const sentDate = emailSent.sentAt ? emailSent.sentAt.slice(0,10) : '';
            emailBtn = `<button class="btn-sm" style="background:rgba(16,185,129,0.08);border-color:rgba(16,185,129,0.25);color:var(--green-text);"
              onclick="resendPaymentEmail('${sId}','${rec.key}','${safeMonth}','${safeYear}','${safeAmt}','${safeDate}')"
              title="Email sent ${sentDate}. Click to resend.">📧 Resend</button>`;
          } else {
            emailBtn = `<button class="btn-sm" style="background:rgba(245,158,11,0.1);border-color:rgba(245,158,11,0.3);color:var(--gold-text);"
              onclick="resendPaymentEmail('${sId}','${rec.key}','${safeMonth}','${safeYear}','${safeAmt}','${safeDate}')"
              title="Send payment confirmation email">📨 Send Email</button>`;
          }
        }

        return `
          <tr>
            <td style="font-family:var(--mono); color:var(--purple-text); font-weight:700;">${rec.year||'—'}</td>
            <td style="font-weight:600;">${rec.month||'—'}</td>
            <td style="font-family:var(--mono); color:var(--cyan-text); font-size:13px;">${rec.date || 'N/A'}</td>
            <td style="font-family:var(--mono); color:var(--gold-text); font-weight:700;">${amt}</td>
            <td>
              <span class="badge badge-${(rec.status||'pending').toLowerCase()}">${(rec.status||'Pending').toUpperCase()}</span>
              ${emailSent && isPaid ? `<div style="font-size:10px; color:var(--green-text); margin-top:3px;">✓ Email sent</div>` : ''}
            </td>
            <td style="display:flex; gap:5px; flex-wrap:wrap;">
              <button class="btn-sm" style="background:rgba(79,142,247,0.1);border-color:rgba(79,142,247,0.3);color:var(--accent);"
                onclick="openPaymentEditModal('${sId}','${rec.key}','${rec.year||'2026'}','${rec.month||'January'}','${rec.date||''}','${rec.status||'Pending'}','${rec.amount||''}')">✏️ Edit</button>
              ${emailBtn}
              <button class="btn-sm" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);"
                onclick="deleteEntry('payments/${sId}/${rec.key}', loadPaymentPreview)">Delete</button>
            </td>
          </tr>
        `;
      }).join('');
    } else {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:16px;">No payment records found for this ID.</td></tr>`;
    }
  };

  // ── Class Dates Preview ──
  // ── Password Requests ──
  async function loadPassRequests() {
    const tbody = document.getElementById('passreq-table-body');
    const snapshot = await get(child(ref(db), 'passRequests'));
    if(!snapshot.exists()) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:var(--text-muted); padding:24px;">No password reset requests.</td></tr>`;
      return;
    }
    const requests = snapshot.val();
    // NOTE: requestedPass/name/studentId can contain attacker-supplied text from the
    // unauthenticated "Forgot Password" form, so everything here is HTML-escaped and
    // action buttons use data-attributes (never inline string concatenation) to avoid
    // both stored XSS and onclick-string injection.
    tbody.innerHTML = Object.entries(requests).map(([key, req]) => `
      <tr>
        <td style="font-family:var(--mono); color:var(--accent); font-weight:700;">${escapeHtml(req.studentId)}</td>
        <td style="font-weight:500;">${escapeHtml(req.name)}</td>
        <td style="font-family:var(--mono); color:var(--gold-text);">•••••</td>
        <td style="color:var(--text-muted); font-size:12px;">${escapeHtml(req.time)}</td>
        <td style="display:flex; gap:6px; flex-wrap:wrap;">
          <button class="btn-sm passreq-approve-btn" style="background:rgba(52,211,153,0.12);border-color:rgba(52,211,153,0.3);color:var(--green-text);" data-key="${escapeHtml(key)}" data-sid="${escapeHtml(req.studentId)}">✅ Approve</button>
          <button class="btn-sm passreq-reject-btn" style="background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.3);color:var(--red-text);" data-key="${escapeHtml(key)}">❌ Reject</button>
        </td>
      </tr>
    `).join('');

    tbody.querySelectorAll('.passreq-approve-btn').forEach(btn => {
      btn.addEventListener('click', () => approvePassRequest(btn.dataset.key, btn.dataset.sid, btn.dataset.newpass));
    });
    tbody.querySelectorAll('.passreq-reject-btn').forEach(btn => {
      btn.addEventListener('click', () => deleteEntry(`passRequests/${btn.dataset.key}`, loadPassRequests));
    });
  }
  window.loadPassRequests = loadPassRequests;

  window.approvePassRequest = async (reqKey, studentId) => {
    if(!confirm(`Send a password reset email to Student ID ${studentId}?`)) return;
    let email = null;
    try {
      const mapSnap = await get(child(ref(db), `loginMap/${studentId}`));
      if(mapSnap.exists()) email = (mapSnap.val() || {}).email || null;
    } catch(_) {}
    if(!email) return alert('No login email found for this student.');
    try { await auth.sendPasswordResetEmail(email); }
    catch(e) { return alert(`❌ Couldn't send the reset email: ${e.message}`); }
    await remove(ref(db, `passRequests/${reqKey}`));
    alert(`✅ Reset email sent for Student ID: ${studentId}`);
    loadPassRequests();
  };

  window.handleLogout = async () => {
    localStorage.removeItem('skillCircleSession');
    localStorage.removeItem('skillCircleLastTab');
    currentSession = null;
    try { await auth.signOut(); } catch(e) { console.warn('Auth sign-out:', e); }
    document.getElementById('portal-page').style.display = 'none';
    document.getElementById('login-page').style.display = 'none';
    document.getElementById('home-page').style.display = 'block';
    document.getElementById('login-id').value = '';
    document.getElementById('login-pass').value = '';
    window.loadHomeStats();
    window.loadHomeNotices();
    window.loadHomeInstructor();
  };

  // ── Restore last tab — moved to end of script after all functions are defined ──

  // Mobile sidebar toggle
  function checkMobile() {
    const topbar = document.getElementById('mobile-topbar');
    if(window.innerWidth <= 768) topbar.style.display = 'flex';
    else { topbar.style.display = 'none'; closeSidebar(); }
  }
  window.toggleSidebar = () => {
    const sidebar = document.querySelector('.sidebar');
    const overlay = document.getElementById('sidebar-overlay');
    const btn = document.getElementById('hamburger-btn');
    const isOpen = sidebar.classList.toggle('open');
    btn.classList.toggle('open');
    if(isOpen) {
      overlay.style.display = 'block';
      requestAnimationFrame(() => overlay.classList.add('visible'));
    } else {
      overlay.classList.remove('visible');
      setTimeout(() => { overlay.style.display = 'none'; }, 250);
    }
  };
  window.closeSidebar = () => {
    document.querySelector('.sidebar').classList.remove('open');
    document.getElementById('hamburger-btn').classList.remove('open');
    const overlay = document.getElementById('sidebar-overlay');
    overlay.classList.remove('visible');
    setTimeout(() => { overlay.style.display = 'none'; }, 250);
  };
  // Auto-close sidebar on nav click (mobile)
  // Use event delegation on sidebar so it works for all nav items including dynamically shown ones
  document.querySelector('.sidebar').addEventListener('click', (e) => {
    const navItem = e.target.closest('.nav-item');
    if(navItem && window.innerWidth <= 768) {
      setTimeout(() => closeSidebar(), 80);
    }
  });
  window.addEventListener('resize', checkMobile);
  checkMobile();
  // ── Expense-category icons (used by the Financial Summary breakdown) ──
  const EXP_ICON_MAP = {
    'Mess Cost':              '🍽️',
    'Transportation':         '🚗',
    'Internet':               '📶',
    'Mobile':                 '📱',
    'University Tuition Fee': '🎓',
  };

  function getExpIcon(cat) {
    return EXP_ICON_MAP[cat] || '💡';
  }

  // ═══════════════════════════════════════════════════
  //  FINANCIAL SUMMARY MODULE
  // ═══════════════════════════════════════════════════
  window.clearSummaryFilters = () => {
    document.getElementById('summary-filter-year').value = '';
    document.getElementById('summary-filter-month').value = '';
    loadFinancialSummary();
  };

  window.loadFinancialSummary = async () => {
    const filterYear = document.getElementById('summary-filter-year')?.value || '';
    const filterMonth = document.getElementById('summary-filter-month')?.value || '';

    const [users, paymentsSnap, expensesSnap, savingsSnap, otherIncomeSnap] = await Promise.all([
      fetchUsersData(),
      get(child(ref(db), 'payments')),
      get(child(ref(db), 'expenses')),
      get(child(ref(db), 'academySavings')),
      get(child(ref(db), 'otherIncome'))
    ]);

    const payments    = paymentsSnap.exists()    ? paymentsSnap.val()    : {};
    const expenses    = expensesSnap.exists()    ? expensesSnap.val()    : {};
    const savingsAll  = savingsSnap.exists()     ? savingsSnap.val()     : {};
    const otherIncome = otherIncomeSnap.exists() ? otherIncomeSnap.val() : {};

    // ── SAVINGS total (single academy-wide pot, not per-student) ──
    let totalSaving = 0;
    Object.entries(savingsAll).forEach(([key, rec]) => {
      if(typeof rec !== 'object' || rec === null) return;
      const recYear = rec.year || (key.includes('_') ? key.split('_')[0] : '');
      const recMonth = rec.month || (key.includes('_') ? key.split('_')[1] : key);
      if(filterYear && recYear !== filterYear) return;
      if(filterMonth && recMonth !== filterMonth) return;
      totalSaving += parseFloat(rec.amount) || 0;
    });

    // ── OTHER INCOME total ──
    let totalOtherIncome = 0;
    Object.values(otherIncome).forEach(rec => {
      if(typeof rec !== 'object' || rec === null) return;
      if(filterYear  && (rec.year  || '') !== filterYear)  return;
      if(filterMonth && (rec.month || '') !== filterMonth) return;
      totalOtherIncome += parseFloat(rec.amount) || 0;
    });

    // ── INCOME: walk every student × every year_month record ──
    let totalIncome = 0, totalDue = 0, totalPending = 0;
    const perStudent = {}; // studentId -> {name, paid, due, pending, totalPaid}

    Object.entries(payments).forEach(([studentId, studentPayments]) => {
      const studentName = (users[studentId] && users[studentId].name) || 'Unknown';
      if(!perStudent[studentId]) perStudent[studentId] = { name: studentName, paid: 0, due: 0, pending: 0, totalPaid: 0 };

      Object.entries(studentPayments).forEach(([key, rec]) => {
        if(typeof rec !== 'object' || rec === null) return;
        const recYear = rec.year || (key.includes('_') ? key.split('_')[0] : '');
        const recMonth = rec.month || (key.includes('_') ? key.split('_')[1] : key);
        if(filterYear && recYear !== filterYear) return;
        if(filterMonth && recMonth !== filterMonth) return;

        const amount = parseFloat(rec.amount) || 0;
        const status = rec.status || 'Pending';

        if(status === 'Paid') {
          totalIncome += amount;
          perStudent[studentId].paid++;
          perStudent[studentId].totalPaid += amount;
        } else if(status === 'Due') {
          totalDue += amount;
          perStudent[studentId].due++;
        } else {
          totalPending += amount;
          perStudent[studentId].pending++;
        }
      });
    });

    // ── APPROXIMATE MONTHLY INCOME: sum of monthlyFee for all Present students ──
    let approxMonthlyIncome = 0;
    Object.values(users).forEach(u => {
      if(u.role === 'admin') return;
      if((u.status || 'Present') !== 'Present') return;
      approxMonthlyIncome += parseFloat(u.monthlyFee) || 0;
    });

    // ── EXPENSES: walk every expense entry, group by category ──
    let totalExpense = 0;
    const perCategory = {}; // category -> {count, total}

    Object.values(expenses).forEach(e => {
      if(filterYear && (e.year || '') !== filterYear) return;
      if(filterMonth && (e.month || '') !== filterMonth) return;
      const amount = parseFloat(e.amount) || 0;
      const category = e.category || 'Other';
      totalExpense += amount;
      if(!perCategory[category]) perCategory[category] = { count: 0, total: 0 };
      perCategory[category].count++;
      perCategory[category].total += amount;
    });

    // ── Render top cards ──
    document.getElementById('summary-total-income').textContent   = `৳${(totalIncome + totalOtherIncome).toLocaleString('en-BD')}`;
    document.getElementById('summary-total-expense').textContent  = `৳${totalExpense.toLocaleString('en-BD')}`;
    document.getElementById('summary-total-saving').textContent   = `৳${totalSaving.toLocaleString('en-BD')}`;
    document.getElementById('summary-other-income').textContent   = `৳${totalOtherIncome.toLocaleString('en-BD')}`;
    document.getElementById('summary-due-amount').textContent     = `৳${totalDue.toLocaleString('en-BD')}`;
    document.getElementById('summary-pending-amount').textContent = `৳${totalPending.toLocaleString('en-BD')}`;
    const approxIncomeEl = document.getElementById('summary-approx-income');
    if(approxIncomeEl) approxIncomeEl.textContent = `৳${approxMonthlyIncome.toLocaleString('en-BD')}`;

    const net = (totalIncome + totalOtherIncome) - totalExpense - totalSaving;
    const netEl = document.getElementById('summary-net-balance');
    netEl.textContent = `${net < 0 ? '-' : ''}৳${Math.abs(net).toLocaleString('en-BD')}`;
    netEl.style.color = net >= 0 ? 'var(--green-text)' : 'var(--red-text)';

    // ── Render income-by-student table ──
    const incomeTbody = document.getElementById('summary-income-table');
    const studentRows = Object.entries(perStudent)
      .filter(([, s]) => s.paid + s.due + s.pending > 0)
      .sort((a, b) => b[1].totalPaid - a[1].totalPaid);

    if(studentRows.length === 0) {
      incomeTbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); padding:20px;">No income records found${(filterYear||filterMonth) ? ' for '+[filterMonth,filterYear].filter(Boolean).join(' ') : ''}.</td></tr>`;
    } else {
      incomeTbody.innerHTML = studentRows.map(([sId, s]) => `
        <tr>
          <td style="font-family:var(--mono); color:var(--accent); font-weight:700;">${sId}</td>
          <td style="font-weight:600;">${s.name}</td>
          <td style="color:var(--green-text); font-weight:700;">${s.paid}</td>
          <td style="color:var(--gold-text); font-weight:700;">${s.due}</td>
          <td style="color:var(--red-text); font-weight:700;">${s.pending}</td>
          <td style="font-family:var(--mono); color:var(--green-text); font-weight:700;">৳${s.totalPaid.toLocaleString('en-BD')}</td>
        </tr>
      `).join('');
    }

    // ── Render expense-by-category table ──
    const expenseTbody = document.getElementById('summary-expense-table');
    const categoryRows = Object.entries(perCategory).sort((a, b) => b[1].total - a[1].total);

    if(categoryRows.length === 0) {
      expenseTbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted); padding:20px;">No expense records found${(filterYear||filterMonth) ? ' for '+[filterMonth,filterYear].filter(Boolean).join(' ') : ''}.</td></tr>`;
    } else {
      expenseTbody.innerHTML = categoryRows.map(([cat, data]) => {
        const pct = totalExpense > 0 ? ((data.total / totalExpense) * 100).toFixed(1) : '0.0';
        const icon = (typeof getExpIcon === 'function') ? getExpIcon(cat) : '💡';
        return `
          <tr>
            <td style="font-weight:600;"><span style="margin-right:6px;">${icon}</span>${cat}</td>
            <td style="font-family:var(--mono); color:var(--text-dim);">${data.count}</td>
            <td style="font-family:var(--mono); color:var(--red-text); font-weight:700;">৳${data.total.toLocaleString('en-BD')}</td>
            <td style="font-family:var(--mono); color:var(--text-muted); font-size:13px;">${pct}%</td>
          </tr>
        `;
      }).join('');
    }
  };

  // ── Phone layout: each table cell carries its column header as data-label (read by the CSS above).
  //    Rows are rendered dynamically, so a MutationObserver keeps the labels up to date. ──
  function labelTableCells(table) {
    const heads = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
    if(!heads.length) return;
    table.querySelectorAll('tbody tr').forEach(tr => {
      [...tr.children].forEach((td, i) => {
        if(td.tagName !== 'TD' || td.colSpan > 1) return;
        const label = heads[i] || '';
        if(td.getAttribute('data-label') !== label) td.setAttribute('data-label', label);
      });
    });
  }
  let tableLabelQueued = false;
  function queueTableLabels() {
    if(tableLabelQueued) return;
    tableLabelQueued = true;
    requestAnimationFrame(() => { tableLabelQueued = false; document.querySelectorAll('.table-wrap table').forEach(labelTableCells); });
  }
  new MutationObserver(queueTableLabels).observe(document.body, { childList: true, subtree: true });
  queueTableLabels();

  // ── Restore last tab — ALL functions now defined above ──
  consumePendingRestore();
  // No saved session means the public homepage is showing — load its live data
  if(!savedSession) {
    window.loadHomeStats();
    window.loadHomeNotices();
    window.loadHomeInstructor();
  }
  window.applyAcademyLogo(); // runs regardless of login state — logo appears everywhere

}); // end DOMContentLoaded