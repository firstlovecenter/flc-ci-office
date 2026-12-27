'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useIsDesktop } from '@/hooks/useMediaQuery';

/**
 * One record's details: a right-hand side sheet on desktop, and a centered
 * safe-area modal on mobile (never a side drawer).
 */
export function RecordSheet({
    open, onClose, title, description, badges, actions, loading, children, wide,
}: {
    open: boolean;
    onClose: () => void;
    title: React.ReactNode;
    description?: React.ReactNode;
    badges?: React.ReactNode;
    /** Pinned to the bottom of the sheet / modal. */
    actions?: React.ReactNode;
    loading?: boolean;
    children?: React.ReactNode;
    wide?: boolean;
}) {
    const isDesktop = useIsDesktop();

    const bodyContent = loading ? (
        <div className="space-y-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-24 w-full" />
        </div>
    ) : children;

    // Wait for mount before deciding between modal (mobile) and side sheet (desktop).
    if (isDesktop === null) return null;

    if (!isDesktop) {
        return (
            <Dialog open={open} onOpenChange={o => !o && onClose()}>
                <DialogContent
                    className={cn(
                        'flex max-h-[calc(100dvh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[calc(100%-1.5rem)] max-w-lg flex-col gap-0 overflow-hidden p-0',
                        wide && 'max-w-2xl',
                    )}
                >
                    <DialogHeader className="shrink-0 space-y-1.5 border-b border-border px-5 pt-4 pr-14 pb-3.5 text-left">
                        <DialogTitle className="flex flex-wrap items-center gap-2 text-lg font-semibold tracking-tight leading-snug">
                            {title}
                            {badges}
                        </DialogTitle>
                        <DialogDescription className={cn(!description && 'sr-only')}>
                            {description ?? 'Details'}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
                        {bodyContent}
                    </div>
                    {actions && !loading && (
                        <div className="flex shrink-0 flex-wrap gap-2 border-t border-border bg-card/80 px-5 py-3">
                            {actions}
                        </div>
                    )}
                </DialogContent>
            </Dialog>
        );
    }

    return (
        <Sheet open={open} onOpenChange={o => !o && onClose()}>
            <SheetContent className={cn('flex w-full flex-col gap-0 p-0', wide ? 'sm:max-w-2xl' : 'sm:max-w-lg')}>
                <SheetHeader className="space-y-1.5 border-b border-border px-5 pt-[calc(1.25rem+env(safe-area-inset-top))] pr-14 pb-4 text-left">
                    <SheetTitle className="flex flex-wrap items-center gap-2 text-lg font-semibold tracking-tight">
                        {title}
                        {badges}
                    </SheetTitle>
                    <SheetDescription className={cn(!description && 'sr-only')}>
                        {description ?? 'Details'}
                    </SheetDescription>
                </SheetHeader>
                <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
                    {bodyContent}
                </div>
                {actions && !loading && (
                    <div className="flex flex-wrap gap-2 border-t border-border bg-card/60 px-5 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
                        {actions}
                    </div>
                )}
            </SheetContent>
        </Sheet>
    );
}

/** A titled block inside a sheet. */
export function SheetSection({ title, action, children, className }: {
    title: string;
    action?: React.ReactNode;
    children: React.ReactNode;
    className?: string;
}) {
    return (
        <section className={cn('space-y-2', className)}>
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
                {action}
            </div>
            {children}
        </section>
    );
}

/** Label/value pairs in two columns. Empty values are skipped. */
export function DetailGrid({ items, className }: {
    items: Array<{ label: string; value: React.ReactNode; full?: boolean } | null | false | '' | undefined>;
    className?: string;
}) {
    return (
        <dl className={cn('grid grid-cols-2 gap-x-4 gap-y-3 text-sm', className)}>
            {items.map((item, i) =>
                item && item.value !== null && item.value !== undefined && item.value !== '' ? (
                    <div key={`${item.label}-${i}`} className={cn('min-w-0', item.full && 'col-span-2')}>
                        <dt className="text-xs text-muted-foreground">{item.label}</dt>
                        <dd className="mt-0.5 break-words text-foreground">{item.value}</dd>
                    </div>
                ) : null,
            )}
        </dl>
    );
}
