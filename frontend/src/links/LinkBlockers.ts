import { createContext, useContext } from 'react';
import { pendingLinkStore, type BlockOutcome, type LinkBlock } from './pendingLink';

export type { BlockOutcome, LinkBlock };

/**
 * What a component uses to hold a waiting link. App provides the real one through context; the
 * default does nothing, so components render without a provider.
 *
 * A `save` block belongs to the request, not the component: it is released only when the request
 * settles (success, failure or throw), even after the registrant has unmounted. Unsaved-text and
 * Undo blocks are cleared by the registrant when it unmounts. Releasing a save block reports
 * `'ok' | 'failed'`; `failed` means the write ended with an error on screen.
 */
export interface LinkBlockers {
  setBlocked(id: string, block: LinkBlock | null, outcome?: BlockOutcome): void;
}

export const noopLinkBlockers: LinkBlockers = {
  setBlocked: () => {},
};

/** The App-provided implementation: registers with the pending-link store. */
export const storeLinkBlockers: LinkBlockers = {
  setBlocked: (id, block, outcome) => pendingLinkStore.setBlock(id, block, outcome),
};

export const LinkBlockersContext = createContext<LinkBlockers>(noopLinkBlockers);

export function useLinkBlockers(): LinkBlockers {
  return useContext(LinkBlockersContext);
}

let saveSequence = 0;

const FRAME_WAIT_CAP_MS = 50;

/**
 * Runs a write as a save block: taken before `write` starts (so it is set before the dialog or field
 * that started it releases its own hold) and released when it settles. `write` returns `'failed'`
 * when it ended with an error on screen; returning nothing or throwing releases as `'ok'` (a throw is
 * rethrown, and admin writes show no error for it).
 */
export async function trackWrite<T extends BlockOutcome | void>(
  blockers: LinkBlockers,
  write: () => Promise<T>,
): Promise<T> {
  saveSequence += 1;
  const id = `save:${saveSequence}`;
  blockers.setBlocked(id, { kind: 'save' });
  let outcome: BlockOutcome = 'ok';
  try {
    const result = await write();
    if (result === 'failed') outcome = 'failed';
    return result;
  } finally {
    // What the write's own result puts on screen (a conflict dialog, an Undo toast) renders after
    // this continuation; let it commit so its hold exists before the save block ends.
    await afterRender();
    blockers.setBlocked(id, null, outcome);
  }
}

/** Resolves once the frame after the current one has started, so React has committed pending updates. */
function afterRender(): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    const done = () => setTimeout(finish, 0);
    // A hidden tab pauses animation frames: the timer bounds the wait so it cannot hold the block.
    setTimeout(finish, FRAME_WAIT_CAP_MS);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(done);
    else done();
  });
}
