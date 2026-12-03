import { Skeleton } from '@/components/ui/skeleton';

/** Instant route fallback (shell stays mounted); matches the assistant's two-column layout. */
export default function Loading() {
  return (
    <div role="status" aria-label="Loading AI assistant" className="flex h-[calc(100dvh-3.5rem-2.5rem)] min-h-[440px] gap-4 lg:h-[calc(100dvh-3.5rem-3rem)]">
      <Skeleton className="hidden w-[272px] shrink-0 rounded-lg lg:block" />
      <Skeleton className="flex-1 rounded-lg" />
    </div>
  );
}
