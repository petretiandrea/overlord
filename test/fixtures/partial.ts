/**
 * A fake of only the members a test reaches. Unlike a bare cast, each of them is checked against the real
 * interface, so the fake cannot drift from it.
 */
export function partial<T>(members: Partial<T>): T {
  return members as T;
}
