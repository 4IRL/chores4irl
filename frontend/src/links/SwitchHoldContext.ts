import { createContext, useContext } from 'react';

// True while a household switch by link must wait (an Undo or Redo toast is armed). App provides it
// from the pending-link store's Undo hold.
export const SwitchHoldContext = createContext(false);

export function useSwitchHold(): boolean {
  return useContext(SwitchHoldContext);
}
