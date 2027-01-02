import { useMemo } from 'react';
import type { Chore, SwipeStyle } from '@customTypes/SharedTypes';
import { choreRowLabel } from '@utils/choreRowLabel';
import ChoreTimerBar from './ChoreTimerBar';

/** The chore a link points at: `ring` is the indigo outline, the rest is the focus target. */
export type LinkHighlight = { id: number; ring: boolean };

type ChoreListProps = {
  chores: Chore[];
  day: Date;
  householdTimezone: string;
  isSimulating: boolean;
  swipeStyle: SwipeStyle;
  onComplete: (id: number, date: Date) => void;
  onDelete: (id: number) => void;
  onEdit?: (id: number) => void;
  onDialogOpenChange?: (open: boolean) => void;
  highlight?: LinkHighlight | null;
  linkNonce?: number;
  /** Focus left the highlighted row and everything inside it. */
  onHighlightBlur?: () => void;
};

export default function ChoreList({
  chores,
  day,
  householdTimezone,
  isSimulating,
  swipeStyle,
  onComplete,
  onDelete,
  onEdit,
  onDialogOpenChange,
  highlight,
  linkNonce,
  onHighlightBlur,
}: ChoreListProps) {
  const highlighted = highlight ? chores.find((c) => c.id === highlight.id) : undefined;
  const highlightLabel = useMemo(
    () => (highlighted ? choreRowLabel(highlighted, day, householdTimezone) : ''),
    [highlighted, day, householdTimezone],
  );
  if (chores.length === 0) {
    return (
      <div>
        <p className="text-gray-400 text-center py-8">No chores yet — tap + Add Chore to get started.</p>
      </div>
    );
  }
  return (
    <div className="space-y-3 pb-4">
      {chores.map((chore) => {
        const isTarget = highlight !== null && highlight !== undefined && highlight.id === chore.id;
        if (!isTarget) {
          return (
            <div key={chore.id} data-chore-id={chore.id}>
              <ChoreTimerBar
                chore={chore}
                day={day}
                householdTimezone={householdTimezone}
                isSimulating={isSimulating}
                swipeStyle={swipeStyle}
                onComplete={onComplete}
                onDelete={onDelete}
                onEdit={onEdit}
                onDialogOpenChange={onDialogOpenChange}
                linkNonce={linkNonce}
              />
            </div>
          );
        }
        const ringClasses = highlight.ring
          ? 'outline-2 outline-offset-[3px] outline-indigo-400 rounded-full'
          : '';
        return (
          <div
            key={chore.id}
            data-chore-id={chore.id}
            tabIndex={-1}
            role="group"
            aria-label={highlightLabel}
            className={`focus-visible:outline-2 focus-visible:outline-indigo-400 ${ringClasses}`.trim()}
            onBlur={(event) => {
              // A row removed while focused is handled by the link (it hands focus to the sentinel).
              if (
                event.currentTarget.isConnected &&
                !event.currentTarget.contains(event.relatedTarget as Node | null)
              )
                onHighlightBlur?.();
            }}
          >
            <ChoreTimerBar
              chore={chore}
              day={day}
              householdTimezone={householdTimezone}
              isSimulating={isSimulating}
              swipeStyle={swipeStyle}
              onComplete={onComplete}
              onDelete={onDelete}
              onEdit={onEdit}
              onDialogOpenChange={onDialogOpenChange}
              linkNonce={linkNonce}
            />
          </div>
        );
      })}
    </div>
  );
}
