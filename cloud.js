// Optional Google sign-in and text-only sync with Firebase (free Spark plan).
import { firebaseConfig } from './firebase-config.js';

const V = '13.5.1';
const BASE = `https://www.gstatic.com/firebasejs/${V}`;

export const cloud = {
  configured: !!(firebaseConfig && firebaseConfig.apiKey),
  ready: false,
  user: null,
  _fb: null,
  _listeners: [],

  onChange(fn) { this._listeners.push(fn); },
  _emit() { this._listeners.forEach(fn => { try { fn(this.user); } catch (e) { console.error(e); } }); },

  async init() {
    if (!this.configured) return;
    try {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${BASE}/firebase-app.js`),
        import(`${BASE}/firebase-auth.js`),
        import(`${BASE}/firebase-firestore.js`)
      ]);
      const app = appMod.initializeApp(firebaseConfig);
      const auth = authMod.getAuth(app);
      let fs;
      try {
        fs = fsMod.initializeFirestore(app, {
          localCache: fsMod.persistentLocalCache({ tabManager: fsMod.persistentMultipleTabManager() })
        });
      } catch (e) {
        fs = fsMod.getFirestore(app);
      }
      this._fb = { authMod, fsMod, auth, fs };
      try { await authMod.getRedirectResult(auth); } catch (e) { console.warn('redirect', e); }
      authMod.onAuthStateChanged(auth, user => {
        this.user = user ? { uid: user.uid, name: user.displayName || '', email: user.email || '' } : null;
        this.ready = true;
        this._emit();
      });
    } catch (e) {
      console.warn('Firebase could not load (offline on first run?)', e);
      this.ready = true;
      this._emit();
    }
  },

  async signIn() {
    if (!this._fb) throw new Error('Cloud sign-in is not available right now. Check your internet connection.');
    const { authMod, auth } = this._fb;
    const provider = new authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      await authMod.signInWithPopup(auth, provider);
    } catch (e) {
      if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) {
        await authMod.signInWithRedirect(auth, provider);
      } else if (e.code !== 'auth/popup-closed-by-user') {
        throw e;
      }
    }
  },

  async signOut() {
    if (this._fb) await this._fb.authMod.signOut(this._fb.auth);
  },

  _itemsCol() {
    const { fsMod, fs } = this._fb;
    return fsMod.collection(fs, 'users', this.user.uid, 'items');
  },

  // Push one item's text record (never the photo).
  async pushItem(item) {
    if (!this._fb || !this.user) return;
    const { fsMod } = this._fb;
    const clean = JSON.parse(JSON.stringify(item));
    fsMod.setDoc(fsMod.doc(this._itemsCol(), item.id), clean).catch(e => console.warn('sync', e));
  },

  async removeItem(id) {
    if (!this._fb || !this.user) return;
    const { fsMod } = this._fb;
    fsMod.deleteDoc(fsMod.doc(this._itemsCol(), id)).catch(e => console.warn('sync', e));
  },

  async pullItems() {
    if (!this._fb || !this.user) return [];
    const { fsMod } = this._fb;
    const snap = await fsMod.getDocs(this._itemsCol());
    return snap.docs.map(d => d.data());
  }
};
