'use client';

import { useEffect, useState } from 'react';
import { Loader2, UserMinus } from 'lucide-react';
import { toast } from '@/lib/toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import GraphMemberPicker, { type LocalPickerUser, type PickerSelection } from '@/components/GraphMemberPicker';
import type { HolderSummary } from '@/lib/account-holders';

interface AccountHoldersProps {
    accountId: string;
    accountName: string;
    localUsers: LocalPickerUser[];
    usersLoading?: boolean;
    /** Called after a holder is added or removed, so the page behind can refresh. */
    onChanged: () => void;
}

const nameOf = (h: { name: string | null; email: string }) => h.name || h.email;

/** What a holder still has open on the account, or null when nothing. */
function openItems(h: HolderSummary): string | null {
    const parts: string[] = [];
    if (h.pendingRequests > 0) parts.push(`${h.pendingRequests} pending request${h.pendingRequests === 1 ? '' : 's'}`);
    if (h.missingReceipts > 0) parts.push(`${h.missingReceipts} missing receipt${h.missingReceipts === 1 ? '' : 's'}`);
    return parts.length ? parts.join(' · ') : null;
}

/** Every holder endpoint answers with the account's holders as they now stand. */
async function fetchHolders(url: string, init?: RequestInit): Promise<HolderSummary[]> {
    const res = await fetch(url, { cache: 'no-store', ...init });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || 'Something went wrong. Please try again.');
    return data.holders;
}

/** Add and remove the people who hold an account. Each change saves on its own. */
export default function AccountHolders({ accountId, accountName, localUsers, usersLoading = false, onChanged }: AccountHoldersProps) {
    const [holders, setHolders] = useState<HolderSummary[] | null>(null);
    const [error, setError] = useState('');
    const [attempt, setAttempt] = useState(0);
    const [selection, setSelection] = useState<PickerSelection | null>(null);
    const [adding, setAdding] = useState(false);
    const [removing, setRemoving] = useState<HolderSummary | null>(null);
    const [confirmOpen, setConfirmOpen] = useState(false);

    const url = `/api/organisations/${accountId}/holders`;

    useEffect(() => {
        let current = true;
        fetchHolders(url)
            .then(list => { if (current) { setHolders(list); setError(''); } })
            .catch((e: Error) => { if (current) setError(e.message); });
        return () => { current = false; };
    }, [url, attempt]);

    const add = async () => {
        if (!selection) return;
        setAdding(true);
        setError('');
        try {
            setHolders(await fetchHolders(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(selection.type === 'local' ? { userId: selection.userId } : { graphMemberId: selection.member.id }),
            }));
            toast.success(`${selection.type === 'local' ? selection.label : selection.member.fullName} now holds ${accountName}`);
            setSelection(null);
            onChanged();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Failed to add holder');
        } finally {
            setAdding(false);
        }
    };

    const remove = async () => {
        if (!removing) return;
        setError('');
        try {
            setHolders(await fetchHolders(`${url}/${removing.id}`, { method: 'DELETE' }));
            toast.success(`${nameOf(removing)} no longer holds ${accountName}`);
            onChanged();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Failed to remove holder');
        }
    };

    return (
        <div className="space-y-2">
            <Label>Holders</Label>
            {error && (
                <Alert variant="destructive">
                    <AlertDescription>
                        {error}
                        {!holders && <Button variant="link" size="sm" className="h-auto p-0 pl-1.5" onClick={() => setAttempt(n => n + 1)}>Try again</Button>}
                    </AlertDescription>
                </Alert>
            )}

            {!holders ? (!error && <Skeleton className="h-14 w-full rounded-xl" />) : holders.length === 0 ? (
                <p className="rounded-xl border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">No holder yet. Add someone below.</p>
            ) : (
                <ul className="divide-y divide-border rounded-xl border border-border">
                    {holders.map(h => {
                        const open = openItems(h);
                        return (
                            <li key={h.id} className="flex items-center gap-3 py-1.5 pl-3 pr-1.5">
                                <Avatar className="size-8 shrink-0">
                                    {h.image && <AvatarImage src={h.image} alt="" />}
                                    <AvatarFallback className="text-xs">{nameOf(h)[0]?.toUpperCase()}</AvatarFallback>
                                </Avatar>
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm text-foreground">{nameOf(h)}</span>
                                    <span className={`block truncate text-xs ${open ? 'text-warning' : 'text-muted-foreground'}`}>{open ?? h.email}</span>
                                </span>
                                <Button
                                    type="button" variant="ghost" size="icon" className="size-10 shrink-0 text-muted-foreground hover:text-destructive"
                                    aria-label={`Remove ${nameOf(h)}`} title={`Remove ${nameOf(h)}`}
                                    onClick={() => { setRemoving(h); setConfirmOpen(true); }}
                                >
                                    <UserMinus className="h-4 w-4" />
                                </Button>
                            </li>
                        );
                    })}
                </ul>
            )}

            {holders && (
                <>
                    <GraphMemberPicker
                        value={selection}
                        onChange={setSelection}
                        localUsers={localUsers}
                        excludeUserIds={holders.map(h => h.id)}
                        placeholder={usersLoading ? 'Loading…' : 'Add a holder by name or email…'}
                        disabled={usersLoading || adding}
                    />
                    {selection && (
                        <Button type="button" className="w-full" onClick={add} disabled={adding}>
                            {adding ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Adding…</> : 'Add holder'}
                        </Button>
                    )}
                    <p className="text-xs text-muted-foreground">
                        Any holder can request withdrawals alone. Changes to holders save straight away.
                    </p>
                </>
            )}

            <ConfirmDialog
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                title="Remove holder"
                description={holders?.length === 1
                    ? 'They will lose access to this account, and it will have no holder until you add one.'
                    : 'They will lose access to this account. The other holders keep theirs.'}
                detail={removing && (
                    <div className="space-y-1.5">
                        <p className="font-medium">{nameOf(removing)}</p>
                        {removing.pendingRequests > 0 && (
                            <p className="text-warning">
                                {removing.pendingRequests === 1 ? '1 pending request stays' : `${removing.pendingRequests} pending requests stay`} in the approval queue. Decline what should not go ahead.
                            </p>
                        )}
                        {removing.missingReceipts > 0 && (
                            <p className="text-warning">
                                {removing.missingReceipts === 1 ? '1 missing receipt' : `${removing.missingReceipts} missing receipts`} will still block new requests on this account once over 24 hours old, until uploaded or waived.
                            </p>
                        )}
                        <p className="text-muted-foreground">Their past transactions stay on the account.</p>
                    </div>
                )}
                confirmLabel="Remove holder"
                destructive
                onConfirm={remove}
            />
        </div>
    );
}
