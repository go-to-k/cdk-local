/** Plain assignment mishandles the key `__proto__`; readers must test with Object.hasOwn, not `in`. */
export function defineOwnKey<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
