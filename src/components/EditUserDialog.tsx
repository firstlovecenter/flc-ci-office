'use client';

import { useState, useEffect } from 'react';
import { Trash2, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useSession } from 'next-auth/react';

interface EditUserDialogProps {
    open: boolean; onClose: () => void; user: any; organisations?: any[];
    onSave?: () => void; onSuccess?: () => void;
    onDelete?: (id: string) => Promise<void>;
    onArchive?: (user: any) => Promise<void>;
    currentUserId?: string; currentUserRole?: string;
}

export default function EditUserDialog({ open, onClose, user, onSave, onSuccess, onDelete, onArchive, currentUserId, currentUserRole }: EditUserDialogProps) {
    const { data: session } = useSession();
    const [phone, setPhone] = useState('');
    const [syncing, setSyncing] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [confirmArchive, setConfirmArchive] = useState(false);
    const [archiving, setArchiving] = useState(false);
    const [error, setError] = useState('');
    const [syncMessage, setSyncMessage] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (user) {
            setPhone(user.phone || '');
            setError('');
            setSyncMessage('');
        }
    }, [user, open]);

    const handleSyncFromGraph = async () => {
        if (!user?.id) return;
        setSyncing(true);
        setError('');
        setSyncMessage('');
        try {
            const r = await fetch(`/api/users/${user.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ syncFromGraph: true }),
            });
            const d = await r.json().catch(() => null);
            if (!r.ok) throw new Error(d?.error || 'Failed to sync from FLC Directory');
            if (d?.phone !== undefined) setPhone(d.phone || '');
            setSyncMessage('Profile synced from FLC Directory.');
            if (onSave) onSave();
            if (onSuccess) onSuccess();
        } catch (e: any) {
            setError(e.message || 'Failed to sync from FLC Directory');
        } finally {
            setSyncing(false);
        }
    };

    const handleDeleteUser = async () => {
        if (!user?.id || !onDelete) return;
        setDeleting(true);
        try { await onDelete(user.id); setConfirmDelete(false); onClose(); }
        catch (e: any) { setError(e.message || 'Failed to delete user'); setConfirmDelete(false); }
        finally { setDeleting(false); }
    };

    const handleArchiveUser = async () => {
        if (!user || !onArchive) return;
        const action = user.archived ? 'unarchive' : 'archive';
        setArchiving(true);
        try { await onArchive(user); setConfirmArchive(false); onClose(); }
        catch (e: any) { setError(e.message || `Failed to ${action} user`); setConfirmArchive(false); }
        finally { setArchiving(false); }
    };

    const handleSave = async () => {
        const trimmedPhone = phone.trim();
        if (!trimmedPhone) { setError('Phone number is required'); return; }
        if (trimmedPhone === (user?.phone || '').trim()) { onClose(); return; }
        setSaving(true);
        setError('');
        setSyncMessage('');
        try {
            const r = await fetch(`/api/users/${user.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: trimmedPhone }),
            });
            if (!r.ok) {
                let msg = 'Failed to update user';
                try { const d = await r.json(); msg = d.error || msg; } catch { msg = await r.text() || msg; }
                throw new Error(msg);
            }
            if (onSave) onSave();
            if (onSuccess) onSuccess();
            onClose();
        } catch (e: any) {
            setError(e.message || 'Error updating user');
        } finally {
            setSaving(false);
        }
    };

    const userId = currentUserId || session?.user?.id;
    const userRole = currentUserRole || session?.user?.role;
    const canDelete = userRole === 'SUPERADMIN' && user?.id !== userId;
    const canArchive = user?.id !== userId;
    const busy = saving || syncing || deleting || archiving;
    const displayName = user ? `${user.title ? `${user.title} ` : ''}${user.name || user.email}` : '';

    return (
        <>
            <Dialog open={open} onOpenChange={v => { if (!v) onClose(); }}>
                <DialogContent className="max-w-sm">
                    <DialogHeader><DialogTitle>Edit user</DialogTitle></DialogHeader>
                    <div className="flex flex-col gap-4 py-2">
                        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
                        {syncMessage && <Alert variant="success"><AlertDescription>{syncMessage}</AlertDescription></Alert>}

                        {/* Read-only FLC Directory identity */}
                        <div className="flex flex-col items-center gap-3">
                            <Avatar className="w-24 h-24 border border-border">
                                {user?.image && <AvatarImage src={user.image} alt={displayName} />}
                                <AvatarFallback className="text-2xl font-semibold">
                                    {user?.name?.[0]?.toUpperCase() || user?.email?.[0]?.toUpperCase() || 'U'}
                                </AvatarFallback>
                            </Avatar>
                            <div className="text-center">
                                <p className="text-base font-semibold text-foreground">{displayName}</p>
                                <p className="text-xs text-muted-foreground">{user?.email}</p>
                                <p className="text-[11px] text-muted-foreground mt-1">
                                    Name, title, email, and photo are synced from the FLC Directory.
                                </p>
                            </div>
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={handleSyncFromGraph}
                                disabled={busy}
                            >
                                {syncing
                                    ? <><Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />Syncing…</>
                                    : <><RefreshCw className="mr-1.5 h-3.5 w-3.5" />Sync from FLC</>}
                            </Button>
                        </div>

                        {/* Role assignments */}
                        {user?.userRoles && user.userRoles.length > 0 && (
                            <div className="rounded-xl border border-border bg-muted/20 p-3">
                                <p className="text-xs font-semibold text-muted-foreground mb-2">Assigned to:</p>
                                {user.userRoles.map((ur: any) => <p key={ur.id} className="text-sm text-foreground">· {ur.organisation?.name}</p>)}
                            </div>
                        )}

                        <div className="space-y-1.5">
                            <Label>Phone Number <span className="text-destructive">*</span></Label>
                            <Input type="tel" placeholder="e.g., 0241234567" value={phone} onChange={e => setPhone(e.target.value)} disabled={busy} />
                            <p className="text-xs text-muted-foreground">
                                Updates SMS alerts and syncs to the FLC Identity Graph across FLC apps.
                            </p>
                        </div>

                        {/* Archive / Delete */}
                        {(canDelete || (canArchive && onArchive)) && (
                            <div className="flex flex-col gap-2 pt-2 border-t border-border">
                                {canArchive && onArchive && (
                                    <Button variant="outline" className={user?.archived ? 'text-success border-success/30' : 'text-warning border-warning/30'} onClick={() => setConfirmArchive(true)} disabled={busy}>
                                        {archiving ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />{user?.archived ? 'Unarchiving…' : 'Archiving…'}</> : user?.archived ? 'Unarchive User' : 'Archive User'}
                                    </Button>
                                )}
                                {canDelete && onDelete && (
                                    <Button variant="destructive" onClick={() => setConfirmDelete(true)} disabled={busy}>
                                        {deleting ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Deleting…</> : <><Trash2 className="mr-1.5 h-4 w-4" />Delete User</>}
                                    </Button>
                                )}
                            </div>
                        )}
                    </div>
                    <DialogFooter className="gap-2">
                        <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
                        <Button onClick={handleSave} disabled={busy}>{saving ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Saving…</> : 'Save'}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <ConfirmDialog
                open={confirmArchive}
                onOpenChange={setConfirmArchive}
                onConfirm={handleArchiveUser}
                title={user?.archived ? 'Unarchive user?' : 'Archive user?'}
                description={user?.archived
                    ? `${displayName} will regain access to CI Office with their existing roles.`
                    : `${displayName} will lose access to CI Office until restored.`}
                confirmLabel={user?.archived ? 'Unarchive' : 'Archive'}
            />

            <ConfirmDialog
                open={confirmDelete}
                onOpenChange={setConfirmDelete}
                onConfirm={handleDeleteUser}
                title="Delete user?"
                description={`Permanently delete ${displayName}? Users with transaction history cannot be deleted and should be archived instead.`}
                confirmLabel="Delete"
                destructive
            />
        </>
    );
}
