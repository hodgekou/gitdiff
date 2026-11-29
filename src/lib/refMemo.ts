// Memo keyed by an object's identity plus a signature string: the value lives exactly as long as the key
// object (WeakMap) and is recomputed when the signature changes. One value per key (the latest signature).

export type RefMemo<K extends object, V> = (key: K, sig: string, compute: () => V) => V;

export function refMemo<K extends object, V>(): RefMemo<K, V> {
  const map = new WeakMap<K, { sig: string; value: V }>();
  return (key, sig, compute) => {
    const hit = map.get(key);
    if (hit && hit.sig === sig) return hit.value;
    const value = compute();
    map.set(key, { sig, value });
    return value;
  };
}
