'use client';

import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import NewTransactionForm from './NewTransactionForm';

interface NewTransactionDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    organisationId?: string | null;
    defaultType?: 'INCOME' | 'EXPENSE' | null;
    /** Fired after a successful submit — refresh the host list here. */
    onCreated?: () => void;
    isLeader?: boolean;
}

/**
 * Safe-area modal on both mobile and desktop, with a fixed header and
 * internally scrollable form body so fields stay clear of the top bar
 * and mobile keyboard.
 */
export default function NewTransactionDialog({
    open,
    onOpenChange,
    organisationId,
    defaultType,
    onCreated,
    isLeader,
}: NewTransactionDialogProps) {
    const title = isLeader ? 'New withdrawal request' : 'New transaction';
    const description = isLeader
        ? 'Submit for approval by your manager.'
        : 'Record a deposit or withdrawal in Ghana Cedis.';

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="flex max-h-[calc(100dvh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[calc(100%-1.5rem)] max-w-lg flex-col gap-0 overflow-hidden p-0">
                <DialogHeader className="shrink-0 border-b border-border px-5 pt-5 pr-14 pb-3.5 text-left">
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <div className="flex-1 overflow-y-auto px-5 py-4">
                    <NewTransactionForm
                        embedded
                        organisationId={organisationId}
                        defaultType={defaultType}
                        onSuccess={() => { onCreated?.(); onOpenChange(false); }}
                        onCancel={() => onOpenChange(false)}
                    />
                </div>
            </DialogContent>
        </Dialog>
    );
}
