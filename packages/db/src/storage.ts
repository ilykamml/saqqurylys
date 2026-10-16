import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { getConfig } from '../../config/src/index.js';
import { documentByteLimit, hasPdfSignature } from '../../connectors/src/documents.js';
import type { DocumentByteAllowance } from '../../connectors/src/types.js';

export interface StoredFile { key: string; hash: string; byteLength: number }
export interface Storage { put(bytes: Uint8Array, visibility?: 'private' | 'public', options?: DocumentByteAllowance): Promise<StoredFile>; get(key: string): Promise<Uint8Array> }

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, 'r');
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export class LocalStorage implements Storage {
  readonly root: string;
  private rootReady?: Promise<void>;
  constructor(root = getConfig().storageDir) { this.root = resolve(root); }

  private prepareRoot(): Promise<void> {
    return this.rootReady ??= (async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      // Another writer may have just created an ancestor without syncing its name.
      for (let path = this.root; ; path = dirname(path)) {
        await syncDirectory(path);
        if (dirname(path) === path) break;
      }
    })().catch(error => { this.rootReady = undefined; throw error; });
  }

  async put(bytes: Uint8Array, visibility: 'private' | 'public' = 'private', options: DocumentByteAllowance = {}): Promise<StoredFile> {
    const documentMaxBytes = documentByteLimit(options.documentMaxBytes);
    const maxBytes = visibility === 'private' && hasPdfSignature(bytes) && documentMaxBytes !== undefined ? documentMaxBytes : 30 * 1024 * 1024;
    if (!bytes.byteLength || bytes.byteLength > maxBytes) throw new Error(`Файл должен быть непустым и не превышать ${maxBytes / (1024 * 1024)} МБ`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const key = `${visibility}/${hash.slice(0, 2)}/${hash}`;
    const path = join(this.root, key);
    await this.prepareRoot();
    await mkdir(join(this.root, visibility, hash.slice(0, 2)), { recursive: true, mode: 0o700 });
    const temporary=join(this.root,visibility,hash.slice(0,2),`.writing-${randomUUID()}`);
    const file=await open(temporary,'wx',0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      try { await link(temporary,path); }
      catch(error){
        if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
        const existing=await readFile(path);
        if(existing.length!==bytes.byteLength||createHash('sha256').update(existing).digest('hex')!==hash)throw new Error('Нарушена целостность файла в хранилище');
      }
    } finally { await file.close(); await rm(temporary,{force:true}); }
    // Persist the final name and newly created prefix/visibility directories before SQL can reference them.
    await syncDirectory(dirname(path));
    await syncDirectory(join(this.root, visibility));
    await syncDirectory(this.root);
    return { key, hash, byteLength: bytes.byteLength };
  }

  async get(key: string): Promise<Uint8Array> {
    if (!/^(private|public)\/[a-f0-9]{2}\/[a-f0-9]{64}$/.test(key)) throw new Error('Недопустимый ключ файла');
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('Выход за пределы хранилища запрещен');
    const bytes = await readFile(path);
    const expected = key.split('/').at(-1);
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Hash файла не совпадает с адресом хранения');
    return bytes;
  }
}

export const storage: Storage = new LocalStorage();
