import { IdSchema } from '@app/protocol';

const storage = 'web-push';
const settings = 'settings';
const ownerKey = 'owner';
let pending: Promise<unknown> = Promise.resolve();

/**
 * Serialize changes to the device subscription across tabs and its worker
 * when Web Locks are available. The fallback orders operations in this context.
 *
 * @param action - Operation using the shared push state.
 * @returns The result of that operation.
 */
export async function withPushLock<T>(action: () => Promise<T>): Promise<T> {
  const { locks } = navigator as Partial<NavigatorLocks>;
  if (locks !== undefined) return locks.request(storage, action);
  const next = pending.then(action);
  pending = next.catch(() => undefined);
  return next;
}

/**
 * Run an operation against the owner setting, shared by the page and worker.
 *
 * @param mode - Transaction mode.
 * @param operation - Operation on the settings object store.
 * @returns The result after the transaction completes.
 */
async function ownerStore<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => { readonly result: T },
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(storage, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(settings);
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(new Error('Could not open the push ownership store.', { cause: request.error }));
    };
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(settings, mode);
      const request = operation(transaction.objectStore(settings));
      transaction.oncomplete = () => {
        resolve(request.result);
      };
      transaction.onabort = () => {
        reject(new Error('Could not save push ownership.', { cause: transaction.error }));
      };
    });
  } finally {
    db.close();
  }
}

/**
 * Read the account that enabled push on this device.
 *
 * @returns The opaque account ID, or null when the browser has no known opt-in.
 */
export async function pushOwner(): Promise<string | null> {
  const value = await ownerStore<unknown>('readonly', (store) => store.get(ownerKey)).catch(
    () => undefined,
  );
  const result = IdSchema.safeParse(value);
  return result.success ? result.data : null;
}

/**
 * Persist or remove the ownership marker without storing subscription credentials.
 *
 * @param owner - Account that opted in, or null after unlinking.
 */
export async function setPushOwner(owner: string | null): Promise<void> {
  await ownerStore<unknown>('readwrite', (store) =>
    owner === null ? store.delete(ownerKey) : store.put(owner, ownerKey),
  );
}
