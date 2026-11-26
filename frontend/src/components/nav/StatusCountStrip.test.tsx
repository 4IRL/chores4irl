import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react';
import StatusCountStrip from './StatusCountStrip';

afterEach(cleanup);

const COUNTS = { done: 3, dueSoon: 1, overdue: 2 };

function segment(key: 'done' | 'due-soon' | 'overdue') {
  return screen.getByTestId(`status-count-segment-${key}`);
}

describe('StatusCountStrip', () => {
  it('labels the counts in one sentence on the group', () => {
    render(<StatusCountStrip counts={COUNTS} />);
    expect(screen.getByRole('group')).toHaveAttribute('aria-label', '3 done today · 1 due soon · 2 overdue');
  });

  it('draws the gray track as a hidden absolute layer first in the group', () => {
    render(<StatusCountStrip counts={COUNTS} />);
    const track = screen.getByRole('group').firstElementChild;
    expect(track).toHaveAttribute('aria-hidden', 'true');
    expect(track).toHaveClass('absolute', 'h-6', 'rounded-full', 'bg-gray-800');
  });

  it('renders non-zero segments as unpressed toggle buttons inside their wrappers', () => {
    render(<StatusCountStrip counts={COUNTS} />);
    const cases = [
      ['done', 'Show 3 chores done today'],
      ['due-soon', 'Show 1 chore due soon'],
      ['overdue', 'Show 2 overdue chores'],
    ] as const;
    for (const [key, name] of cases) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(button).toHaveAttribute('type', 'button');
      expect(within(segment(key)).getByRole('button')).toBe(button);
      expect(segment(key)).not.toHaveAttribute('aria-hidden');
    }
  });

  it('keeps a zero, inactive segment mounted, empty and hidden, with no button', () => {
    render(<StatusCountStrip counts={{ done: 3, dueSoon: 0, overdue: 2 }} />);
    const zero = segment('due-soon');
    expect(zero).toBeEmptyDOMElement();
    expect(zero).toHaveAttribute('aria-hidden', 'true');
    expect(zero.style.flex).toBe('0 1 0%');
    expect(zero).not.toHaveClass('min-w-12');
    expect(within(zero).queryByRole('button', { hidden: true })).toBeNull();
  });

  it('sizes non-zero wrappers by count with a 48 px min-width, and puts the fill on the inner span', () => {
    render(<StatusCountStrip counts={{ done: 3, dueSoon: 0, overdue: 2 }} />);
    expect(segment('done').style.flex).toBe('3 1 0%');
    expect(segment('done')).toHaveClass(
      'min-w-12',
      'transition-[flex-grow]',
      'motion-reduce:transition-none',
    );
    expect(segment('overdue').style.flex).toBe('2 1 0%');
    expect(segment('overdue')).toHaveClass('min-w-12', 'transition-[flex-grow]');
    const fill = within(segment('done')).getByTestId('status-count-fill-done');
    expect(fill).toHaveClass('bg-green-500/50');
    expect(segment('done')).not.toHaveClass('bg-green-500/50');
  });

  it('rounds the first and last shown fills and turns transitions off under reduced motion', () => {
    render(<StatusCountStrip counts={{ done: 3, dueSoon: 0, overdue: 2 }} />);
    const doneFill = screen.getByTestId('status-count-fill-done');
    const overdueFill = screen.getByTestId('status-count-fill-overdue');
    expect(doneFill).toHaveClass('rounded-l-full');
    expect(doneFill).not.toHaveClass('rounded-r-full');
    expect(overdueFill).toHaveClass('rounded-r-full');
    expect(overdueFill).not.toHaveClass('rounded-l-full');
    for (const fill of [doneFill, overdueFill]) expect(fill).toHaveClass('motion-reduce:transition-none');
    cleanup();

    render(<StatusCountStrip counts={{ done: 0, dueSoon: 1, overdue: 0 }} />);
    const dueSoonFill = screen.getByTestId('status-count-fill-due-soon');
    expect(dueSoonFill).toHaveClass('rounded-l-full', 'rounded-r-full', 'motion-reduce:transition-none');
  });

  it("highlights the active segment and fades only the others' backgrounds", () => {
    render(<StatusCountStrip counts={COUNTS} active="overdue" />);
    expect(screen.getByRole('button', { name: 'Show 2 overdue chores' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const activeFill = screen.getByTestId('status-count-fill-overdue');
    expect(activeFill).toHaveClass('ring-inset', 'after:bg-white/20', 'bg-red-500/50');
    expect(activeFill).not.toHaveClass('bg-red-500/20');
    const doneFill = screen.getByTestId('status-count-fill-done');
    const dueSoonFill = screen.getByTestId('status-count-fill-due-soon');
    expect(doneFill).toHaveClass('bg-green-500/20', 'text-white', 'transition-colors');
    expect(doneFill).not.toHaveClass('bg-green-500/50');
    expect(dueSoonFill).toHaveClass('bg-orange-500/20', 'text-white', 'transition-colors');
    expect(dueSoonFill).not.toHaveClass('bg-orange-500/50');
    for (const fill of [activeFill, doneFill, dueSoonFill]) expect(fill).not.toHaveClass('opacity-40');
  });

  it('fades no fill when no filter is active', () => {
    render(<StatusCountStrip counts={COUNTS} active={null} />);
    const fills = [
      ['done', 'bg-green-500/50'],
      ['due-soon', 'bg-orange-500/50'],
      ['overdue', 'bg-red-500/50'],
    ] as const;
    for (const [key, bg] of fills) {
      const fill = screen.getByTestId(`status-count-fill-${key}`);
      expect(fill).toHaveClass(bg);
      expect(fill).not.toHaveClass('opacity-40');
    }
  });

  it('rounds each button like its fill so the focus outline follows the fill', () => {
    render(<StatusCountStrip counts={COUNTS} />);
    const first = screen.getByRole('button', { name: 'Show 3 chores done today' });
    const middle = screen.getByRole('button', { name: 'Show 1 chore due soon' });
    const last = screen.getByRole('button', { name: 'Show 2 overdue chores' });
    expect(first).toHaveClass('rounded-l-full');
    expect(first).not.toHaveClass('rounded-r-full', 'rounded-full');
    expect(middle).not.toHaveClass('rounded-l-full', 'rounded-r-full', 'rounded-full');
    expect(last).toHaveClass('rounded-r-full');
    expect(last).not.toHaveClass('rounded-l-full', 'rounded-full');
    cleanup();

    render(<StatusCountStrip counts={{ done: 0, dueSoon: 1, overdue: 0 }} />);
    const only = screen.getByRole('button', { name: 'Show 1 chore due soon' });
    expect(only).toHaveClass('rounded-l-full', 'rounded-r-full');
    expect(only).not.toHaveClass('rounded-full');
  });

  it('calls onSelect with the bucket, also for the active segment', () => {
    const onSelect = vi.fn();
    render(<StatusCountStrip counts={COUNTS} active="overdue" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 chores done today' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 chore due soon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 overdue chores' }));
    expect(onSelect.mock.calls).toEqual([['done'], ['dueSoon'], ['overdue']]);
  });

  it('keeps an active segment at count 0 as a pressed 48 px button', () => {
    render(<StatusCountStrip counts={{ done: 2, dueSoon: 0, overdue: 1 }} active="dueSoon" />);
    const wrapper = segment('due-soon');
    expect(wrapper).toHaveClass('min-w-12');
    expect(wrapper.style.flex).toBe('0 1 0%');
    expect(wrapper).not.toHaveAttribute('aria-hidden');
    const button = within(wrapper).getByRole('button', { name: 'Show 0 chores due soon' });
    expect(button).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders one full green 0 segment when every count is zero and no filter is active', () => {
    render(<StatusCountStrip counts={{ done: 0, dueSoon: 0, overdue: 0 }} />);
    expect(screen.getByRole('group')).toHaveAttribute('aria-label', '0 done today · 0 due soon · 0 overdue');
    const only = screen.getByTestId('status-count-segment-empty');
    expect(only).toHaveTextContent('0');
    expect(only).toHaveClass('bg-green-500/50', 'h-6', 'rounded-full');
    expect(screen.queryByRole('button')).toBeNull();
    for (const key of ['done', 'due-soon', 'overdue']) {
      expect(screen.queryByTestId(`status-count-segment-${key}`)).toBeNull();
    }
  });

  it('gives the active segment the full width when every count is zero', () => {
    render(<StatusCountStrip counts={{ done: 0, dueSoon: 0, overdue: 0 }} active="overdue" />);
    const wrapper = segment('overdue');
    expect(wrapper.style.flex).toBe('1 1 0%');
    expect(within(wrapper).getByRole('button')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('status-count-segment-empty')).toBeNull();
  });

  it('adds no live region', () => {
    const { container } = render(<StatusCountStrip counts={COUNTS} active="done" />);
    expect(container.querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull();
  });

  it('is sticky on phones and static from sm up', () => {
    render(<StatusCountStrip counts={{ done: 1, dueSoon: 0, overdue: 0 }} />);
    expect(screen.getByTestId('status-count-strip')).toHaveClass('sticky', 'top-0', 'z-[15]', 'sm:static');
  });
});
