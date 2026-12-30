// WearWise local storage (IndexedDB). Photos never leave the phone.
const DB_NAME = 'wearwise';
const DB_VERSION = 4;
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('logs')) db.createObjectStore('logs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('outfits')) db.createObjectStore('outfits', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('feedback')) db.createObjectStore('feedback', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('plans')) db.createObjectStore('plans', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('trips')) db.createObjectStore('trips', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    const r = fn(s);
    if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const db = {
  allItems: () => tx('items', 'readonly', s => s.getAll()),
  getItem: id => tx('items', 'readonly', s => s.get(id)),
  putItem: item => tx('items', 'readwrite', s => s.put(item)),
  deleteItem: id => tx('items', 'readwrite', s => s.delete(id)),
  allLogs: () => tx('logs', 'readonly', s => s.getAll()),
  getLog: id => tx('logs', 'readonly', s => s.get(id)),
  putLog: log => tx('logs', 'readwrite', s => s.put(log)),
  all: store => tx(store, 'readonly', s => s.getAll()),
  get: (store, id) => tx(store, 'readonly', s => s.get(id)),
  put: (store, obj) => tx(store, 'readwrite', s => s.put(obj)),
  getPhoto: key => tx('photos', 'readonly', s => s.get(key)),
  putPhoto: rec => tx('photos', 'readwrite', s => s.put(rec)),
  deletePhoto: key => tx('photos', 'readwrite', s => s.delete(key)),
  getMeta: key => tx('meta', 'readonly', s => s.get(key)).then(r => (r ? r.value : undefined)),
  // Used when restoring a backup: all the records go in together, or none do.
  putLists: (lists, wishlist) => openDb().then(d => new Promise((resolve, reject) => {
    const t = d.transaction([...Object.keys(lists), 'meta'], 'readwrite');
    for (const [name, list] of Object.entries(lists)) list.forEach(r => t.objectStore(name).put(r));
    if (wishlist) t.objectStore('meta').put({ key: 'wishlist', value: wishlist });
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  })),
  // Used by "Delete my account and data": empties every store on this phone.
  clearAll: () => openDb().then(d => new Promise((resolve, reject) => {
    const names = [...d.objectStoreNames];
    const t = d.transaction(names, 'readwrite');
    names.forEach(n => t.objectStore(n).clear());
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  })),
  setMeta: (key, value) => tx('meta', 'readwrite', s => s.put({ key, value }))
};
