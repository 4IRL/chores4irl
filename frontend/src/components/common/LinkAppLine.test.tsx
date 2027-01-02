import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import LinkAppLine from './LinkAppLine';
import { SwitchHoldContext } from '../../links/SwitchHoldContext';
import { CONNECTION_COPY, appLineText } from '../../links/appLineText';
import { pendingLinkStore, type PendingLinkState } from '../../links/pendingLink';

afterEach(() => {
  cleanup();
  pendingLinkStore.reset();
  document.documentElement.style.removeProperty('scroll-padding-top');
});

function capture(choreId: number | null = null) {
  pendingLinkStore.capture({ householdId: 2, choreId });
}

describe('LinkAppLine', () => {
  it('is in the DOM empty before it is filled', async () => {
    capture();
    pendingLinkStore.set({ phase: 'needs-connection' });

    render(<LinkAppLine />);

    const line = screen.getByTestId('link-app-line');
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveTextContent('');
    expect(await screen.findByText(CONNECTION_COPY)).toBeInTheDocument();
  });

  it('renders no box while empty and a sticky z-[25] box below the strip when filled', async () => {
    render(<LinkAppLine belowStrip />);
    const line = screen.getByTestId('link-app-line');
    expect(line).not.toHaveAttribute('class');

    act(() => {
      capture();
      pendingLinkStore.set({ phase: 'needs-connection' });
    });
    await screen.findByText(CONNECTION_COPY);

    expect(line).toHaveClass('sticky', 'z-[25]', 'top-12', 'sm:top-0', 'bg-gray-800');
  });

  it('sticks to the top with no strip', async () => {
    capture();
    pendingLinkStore.set({ phase: 'needs-connection' });
    render(<LinkAppLine />);
    await screen.findByText(CONNECTION_COPY);
    expect(screen.getByTestId('link-app-line')).toHaveClass('top-0');
    expect(screen.getByTestId('link-app-line')).not.toHaveClass('top-12');
  });

  it('shows the Undo copy when the Undo hold is the only thing holding a household switch', async () => {
    capture();
    render(
      <SwitchHoldContext.Provider value={true}>
        <LinkAppLine />
      </SwitchHoldContext.Provider>,
    );
    expect(await screen.findByText('The linked household opens when the Undo message closes.')).toBeVisible();
  });
});

describe('appLineText', () => {
  function state(patch: Partial<PendingLinkState>): PendingLinkState {
    return { ...pendingLinkStore.get(), ...patch };
  }

  it('is empty without a link', () => {
    expect(appLineText(state({}), false)).toBe('');
  });

  it('shows the connection copy for needs-connection and for a list that needs one, never once shown', () => {
    capture(7);
    const base = pendingLinkStore.get();
    expect(appLineText({ ...base, phase: 'needs-connection' }, false)).toBe(CONNECTION_COPY);
    expect(appLineText({ ...base, listNeedsConnection: true }, false)).toBe(CONNECTION_COPY);
    expect(appLineText({ ...base, phase: 'needs-connection', shown: true }, false)).toBe('');
  });

  it('stays empty while a dialog or admin line speaks, and for parked or fallback links', () => {
    capture(7);
    const base = pendingLinkStore.get();
    const waiting = { ...base, phase: 'needs-connection' as const };
    expect(appLineText({ ...waiting, waitingFor: { kind: 'dialog' } }, false)).toBe('');
    expect(appLineText({ ...waiting, waitingFor: { kind: 'admin', label: 'x' } }, false)).toBe('');
    expect(appLineText({ ...base, parked: true }, true)).toBe('');
    expect(appLineText({ ...base, phase: 'fallback' }, true)).toBe('');
  });

  it('names the chore or household in the Undo copy', () => {
    capture(7);
    expect(appLineText(pendingLinkStore.get(), true)).toBe(
      'The linked chore opens when the Undo message closes.',
    );
  });
});
