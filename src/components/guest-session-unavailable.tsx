import { Button } from "@/components/ui/button";

export function GuestSessionUnavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <section className="mx-auto max-w-lg border-y border-border py-14 text-center">
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-primary">Private access</p>
      <h1 className="mt-3 font-display text-2xl font-bold text-foreground">Couldn’t open this view</h1>
      <p className="mx-auto mt-2 max-w-sm text-sm text-muted-foreground">
        Please try again. Your saved Wi-Fi results remain private.
      </p>
      <Button type="button" className="mt-6" onClick={onRetry}>
        Try again
      </Button>
    </section>
  );
}