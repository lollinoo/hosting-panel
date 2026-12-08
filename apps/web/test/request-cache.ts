// React's `cache` outside a server render calls the function every time. `app-stack-pages.tsx` renders every page of an
// application in turn, and in the panel the pages share one read of the application through `cache`; this stands in for that,
// only while that helper runs. A test file that uses the helper mocks `react` with `requestScopedReact`.
const memos = new Set<Map<string, unknown>>();
let active = false;

export async function requestScopedReact(importOriginal: () => Promise<typeof import("react")>) {
  const react = await importOriginal();
  const cache = <A extends unknown[], R>(fn: (...args: A) => R) => {
    const memo = new Map<string, unknown>();
    memos.add(memo);
    return (...args: A): R => {
      if (!active) return fn(...args);
      const key = JSON.stringify(args);
      if (!memo.has(key)) memo.set(key, fn(...args));
      return memo.get(key) as R;
    };
  };
  return { ...react, cache };
}

/** Runs `body` as one request: what `cache` read inside is read once, and forgotten after. */
export async function inOneRequest<T>(body: () => Promise<T>): Promise<T> {
  for (const m of memos) m.clear();
  active = true;
  try {
    return await body();
  } finally {
    active = false;
  }
}
