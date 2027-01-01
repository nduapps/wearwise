// Optional Google sign-in and text-only sync with Firebase (free Spark plan).
import { firebaseConfig } from './firebase-config.js';

const V = '13.5.1';
const BASE = `https://www.gstatic.com/firebasejs/${V}`;

// Every collection WearWise syncs. Deleting an account must clear all of them.
export const COLLECTIONS = ['items', 'wearLogs', 'outfits', 'feedback', 'plans', 'trips', 'settings', 'wishlist'];

export const cloud = {
  deleting: false,
  hold: false, // true until it is known whose wardrobe is open, so nothing is sent to the wrong account
  configured: !!(firebaseConfig && firebaseConfig.apiKey),
  ready: false,
  user: null,
  _fb: null,
  _listeners: [],

  onChange(fn) { this._listeners.push(fn); },
  _emit() { this._listeners.forEach(fn => { try { fn(this.user); } catch (e) { console.error(e); } }); },

  init() { return (this._starting = this._init()); },
  async _init() {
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
        if (user && user.uid !== this.user?.uid) this.hold = true;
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
    if (!this._fb && !this.ready) await this._starting;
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

  // Permanently deletes the synced records, then the account itself.
  async deleteAccount() {
    if (!this._fb || !this.user) throw new Error('Sign in first, then try again.');
    const { authMod, fsMod, auth, fs } = this._fb;
    const me = auth.currentUser;
    // Google only allows deletion soon after signing in, so confirm the account first if needed.
    const age = Date.now() - Date.parse(me.metadata.lastSignInTime || 0);
    if (!(age < 4 * 60000)) {
      const provider = new authMod.GoogleAuthProvider();
      provider.setCustomParameters({ login_hint: me.email || '' });
      await authMod.reauthenticateWithPopup(me, provider);
    }
    this.deleting = true;
    try {
      for (const name of COLLECTIONS) {
        const snap = await fsMod.getDocsFromServer(this._col(name));
        for (let i = 0; i < snap.docs.length; i += 400) {
          const batch = fsMod.writeBatch(fs);
          snap.docs.slice(i, i + 400).forEach(d => batch.delete(d.ref));
          await batch.commit();
        }
      }
      await authMod.deleteUser(me);
      // Clear the copy Firebase keeps on this phone. The account is already gone, so a failure here is harmless.
      try { await fsMod.terminate(fs); await fsMod.clearIndexedDbPersistence(fs); } catch (e) { console.warn('cache', e); }
    } catch (e) {
      this.deleting = false;
      throw e;
    }
  },

  _col(name) {
    const { fsMod, fs } = this._fb;
    return fsMod.collection(fs, 'users', this.user.uid, name);
  },

  // Push one text record (never photos). Collections: items, wearLogs.
  async pushDoc(colName, obj) {
    if (!this._fb || !this.user || this.deleting || this.hold) return;
    const { fsMod } = this._fb;
    const clean = JSON.parse(JSON.stringify(obj));
    fsMod.setDoc(fsMod.doc(this._col(colName), obj.id), clean).catch(e => console.warn('sync', e));
  },
  pushItem(item) { return this.pushDoc('items', item); },

  async pullCol(colName) {
    if (!this._fb || !this.user) return [];
    const { fsMod } = this._fb;
    const snap = await fsMod.getDocs(this._col(colName));
    return snap.docs.map(d => d.data());
  }
};
