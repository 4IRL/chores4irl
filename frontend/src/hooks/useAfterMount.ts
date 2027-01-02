import { useEffect, useState } from 'react';

/**
 * False on the first commit, true from the next one (after one zero-delay timer). Lets an
 * always-mounted live region exist empty before its text arrives, so the text is announced.
 */
export function useAfterMount(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 0);
    return () => clearTimeout(timer);
  }, []);
  return ready;
}
