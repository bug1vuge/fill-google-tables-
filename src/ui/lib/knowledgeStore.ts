import { createStore, del, get, set } from 'idb-keyval';
import { KnowledgeBase, type KnowledgeFile } from '../../core/knowledge';

const store = createStore('fill-google-tables-knowledge', 'kb');
const KEY = 'knowledge.v1';

/** Loads the local base merged with the default base shipped with the site (public/knowledge.json). */
export async function loadKnowledge(): Promise<{ kb: KnowledgeBase; builtIn: number }> {
  const kb = new KnowledgeBase();
  let builtIn = 0;
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}knowledge.json`, { cache: 'no-cache' });
    if (res.ok) {
      const shipped = KnowledgeBase.fromFile(await res.json());
      builtIn = shipped.size;
      kb.addAll(shipped.entries());
    }
  } catch {
    /* no default base shipped */
  }
  try {
    const local = await get<KnowledgeFile>(KEY, store);
    if (local) kb.addAll(KnowledgeBase.fromFile(local).entries()); // local decisions win
  } catch (e) {
    console.warn('knowledge', e);
  }
  return { kb, builtIn };
}

export async function saveKnowledge(kb: KnowledgeBase): Promise<void> {
  await set(KEY, kb.toFile(), store);
}

export async function clearKnowledge(): Promise<void> {
  await del(KEY, store);
}
