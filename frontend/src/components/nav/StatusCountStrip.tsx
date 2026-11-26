import type { StatusBucket, StatusCounts } from '@utils/choreStatusCounts';

type StatusCountStripProps = {
  counts: StatusCounts;
  active?: StatusBucket | null;
  onSelect?: (bucket: StatusBucket) => void;
};

type SegmentSpec = {
  bucket: StatusBucket;
  key: string;
  fill: string;
  fadedFill: string;
  label: (count: number) => string;
};

const choreWord = (count: number) => (count === 1 ? 'chore' : 'chores');

const SEGMENTS: SegmentSpec[] = [
  {
    bucket: 'done',
    key: 'done',
    fill: 'bg-green-500/50',
    fadedFill: 'bg-green-500/20',
    label: (n) => `Show ${n} ${choreWord(n)} done today`,
  },
  {
    bucket: 'dueSoon',
    key: 'due-soon',
    fill: 'bg-orange-500/50',
    fadedFill: 'bg-orange-500/20',
    label: (n) => `Show ${n} ${choreWord(n)} due soon`,
  },
  {
    bucket: 'overdue',
    key: 'overdue',
    fill: 'bg-red-500/50',
    fadedFill: 'bg-red-500/20',
    label: (n) => `Show ${n} overdue ${choreWord(n)}`,
  },
];

const SEGMENT_TRANSITION = 'transition-[flex-grow] duration-300 ease-in-out motion-reduce:transition-none';
const BAR_TEXT = 'h-6 flex items-center justify-center text-white text-xs font-semibold relative';
const FILL_BASE =
  `${BAR_TEXT} w-full overflow-hidden ` + 'transition-colors duration-300 motion-reduce:transition-none';
const BUTTON_BASE =
  'h-12 w-full py-3 flex focus-visible:outline-2 focus-visible:outline-indigo-400 focus-visible:-outline-offset-2';
const ACTIVE_FILL = 'ring-2 ring-inset ring-white/70 after:absolute after:inset-0 after:bg-white/20';

export default function StatusCountStrip({ counts, active = null, onSelect }: StatusCountStripProps) {
  const { done, dueSoon, overdue } = counts;
  const label = `${done} done today · ${dueSoon} due soon · ${overdue} overdue`;
  const allZero = done === 0 && dueSoon === 0 && overdue === 0;
  const isShown = (spec: SegmentSpec) => counts[spec.bucket] > 0 || spec.bucket === active;
  const shownBuckets = SEGMENTS.filter(isShown).map((spec) => spec.bucket);
  const firstShown = shownBuckets[0];
  const lastShown = shownBuckets[shownBuckets.length - 1];

  return (
    <div
      data-testid="status-count-strip"
      className="sticky top-0 z-[15] sm:static px-4 bg-gray-900/90 backdrop-blur-md"
    >
      <div role="group" aria-label={label} className="relative flex h-12 items-center">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-3 h-6 rounded-full bg-gray-800"
        />
        {allZero && active === null ? (
          <div
            aria-hidden="true"
            data-testid="status-count-segment-empty"
            style={{ flex: '1 1 0%' }}
            className={`${BAR_TEXT} rounded-full bg-green-500/50`}
          >
            0
          </div>
        ) : (
          SEGMENTS.map((spec) => {
            const count = counts[spec.bucket];
            const shown = isShown(spec);
            const isActive = spec.bucket === active;
            let flex = '0 1 0%';
            if (count > 0) flex = `${count} 1 0%`;
            else if (isActive && allZero) flex = '1 1 0%';
            if (!shown) {
              return (
                <div
                  key={spec.key}
                  aria-hidden="true"
                  data-testid={`status-count-segment-${spec.key}`}
                  style={{ flex }}
                  className={SEGMENT_TRANSITION}
                />
              );
            }
            const faded = !isActive && active !== null;
            const rounding: string[] = [];
            if (spec.bucket === firstShown) rounding.push('rounded-l-full');
            if (spec.bucket === lastShown) rounding.push('rounded-r-full');
            const fillClasses = [FILL_BASE, faded ? spec.fadedFill : spec.fill, ...rounding];
            if (isActive) fillClasses.push(ACTIVE_FILL);
            const buttonClasses = [BUTTON_BASE, ...rounding];
            return (
              <div
                key={spec.key}
                data-testid={`status-count-segment-${spec.key}`}
                style={{ flex }}
                className={`${SEGMENT_TRANSITION} min-w-12`}
              >
                <button
                  type="button"
                  aria-pressed={isActive}
                  aria-label={spec.label(count)}
                  onClick={() => onSelect?.(spec.bucket)}
                  className={buttonClasses.join(' ')}
                >
                  <span
                    data-testid={`status-count-fill-${spec.key}`}
                    aria-hidden="true"
                    className={fillClasses.join(' ')}
                  >
                    {count > 0 ? count : null}
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
