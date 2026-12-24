// 目录句柄持久化（IndexedDB）+ 权限恢复 + R2 降级（T06）
// 降级策略：IndexedDB 任何一步不可用（被策略禁用、脏数据、异常）都静默回退到
// 「无句柄」状态，由启动流程走重选目录路径，绝不抛错阻断启动。

export type HandleBackend = {
  get(): Promise<unknown>;
  set(value: unknown): Promise<void>;
  remove(): Promise<void>;
};

// Chromium 的 FileSystemDirectoryHandle 带权限方法，但 TS lib.dom 未声明，此处补齐
export type VaultDirHandle = FileSystemDirectoryHandle & {
  queryPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
};

export type DirHandleStore = {
  save(handle: VaultDirHandle): Promise<boolean>;
  load(): Promise<VaultDirHandle | null>;
  clear(): Promise<boolean>;
};

function isDirHandle(value: unknown): value is VaultDirHandle {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { kind?: unknown; queryPermission?: unknown };
  return v.kind === 'directory' && typeof v.queryPermission === 'function';
}

export function createHandleStore(backend: HandleBackend): DirHandleStore {
  return {
    async save(handle) {
      try {
        await backend.set(handle);
        return true;
      } catch {
        return false;
      }
    },
    async load() {
      try {
        const value = await backend.get();
        return isDirHandle(value) ? value : null;
      } catch {
        return null;
      }
    },
    async clear() {
      try {
        await backend.remove();
        return true;
      } catch {
        return false;
      }
    },
  };
}

const DB_NAME = 'offearly';
const DB_VERSION = 1;
const STORE_NAME = 'handles';
const DIR_KEY = 'vaultDir';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    request.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

function request<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode);
        const req = run(tx.objectStore(STORE_NAME));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
      }),
  );
}

const indexedDbBackend: HandleBackend = {
  get: () => request('readonly', (store) => store.get(DIR_KEY)).then((v) => v ?? null),
  set: (value) => request('readwrite', (store) => store.put(value, DIR_KEY)).then(() => undefined),
  remove: () => request('readwrite', (store) => store.delete(DIR_KEY)).then(() => undefined),
};

export const handleStore: DirHandleStore = createHandleStore(indexedDbBackend);

type PermissionHandle = Pick<VaultDirHandle, 'queryPermission' | 'requestPermission'>;

const READWRITE = { mode: 'readwrite' } as const;
/** 写探测文件。优先放进 `.backup/`，避免在库根目录留下垃圾。 */
const PROBE_FILE = '.offearly-perm';

function userActivationActive(): boolean {
  try {
    return navigator.userActivation?.isActive === true;
  } catch {
    return false;
  }
}

function errorName(e: unknown): string {
  return typeof e === 'object' && e !== null && 'name' in e ? String(e.name) : '';
}

/**
 * 句柄从 IndexedDB 恢复之后，Chromium 经常让 `queryPermission({mode:'readwrite'})`
 * 仍返回 `prompt`，即便这次会话的授权还在，或用户已经选过「每次访问都允许」。
 * 这时直接挡在「授权并继续」上，就是已授权却反复要授权。
 *
 * `requestPermission` 在授权其实还在时不会弹窗，直接返回 `granted`
 * （没有用户手势且真要弹窗时，它抛 SecurityError，而不是静默弹框）。
 * 再退一步：权限还在时，对目录的一次写入会成功，同样不必再点一次。
 */
export async function verifyPermission(
  handle: PermissionHandle,
  requestIfDenied: boolean,
): Promise<boolean> {
  if (await queryGranted(handle)) return true;

  const activation = userActivationActive();
  // 静默检查遇到「正在发生的用户手势」时不能调用 requestPermission：
  // 那会在用户没点「授权并继续」的情况下直接弹出系统框。
  const mayRequest = requestIfDenied || !activation;
  if (mayRequest) {
    const state = await requestState(handle);
    if (state === 'granted') return true;
    if (state === 'denied') return false;
  }

  if (!activation && (await probeWriteGranted(handle))) return true;
  return false;
}

async function queryGranted(handle: PermissionHandle): Promise<boolean> {
  try {
    const first = await handle.queryPermission(READWRITE);
    if (first === 'granted') return true;
    // 刚从 IndexedDB 取出时，第一次查询可能是过期的 prompt，紧接着再查一次才是 granted。
    if (first !== 'prompt') return false;
    return (await handle.queryPermission(READWRITE)) === 'granted';
  } catch {
    return false;
  }
}

async function requestState(handle: PermissionHandle): Promise<PermissionState | null> {
  try {
    return await handle.requestPermission(READWRITE);
  } catch {
    return null;
  }
}

async function probeWriteGranted(handle: PermissionHandle): Promise<boolean> {
  const dir = handle as Partial<FileSystemDirectoryHandle>;
  if (typeof dir.getFileHandle !== 'function') return false;

  let parent: FileSystemDirectoryHandle = dir as FileSystemDirectoryHandle;
  if (typeof dir.getDirectoryHandle === 'function') {
    try {
      parent = await dir.getDirectoryHandle('.backup');
    } catch (e) {
      if (errorName(e) === 'NotAllowedError' || errorName(e) === 'SecurityError') return false;
    }
  }

  let created = false;
  try {
    const file = await parent.getFileHandle(PROBE_FILE, { create: true });
    created = true;
    const writable = await file.createWritable();
    await writable.write('1');
    await writable.close();
    return true;
  } catch {
    return false;
  } finally {
    if (created) {
      try {
        await parent.removeEntry(PROBE_FILE);
      } catch {
        // 探测文件留在 .backup 里也比把已授权的用户挡在门外强。
      }
    }
  }
}
