'use client';

import { useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { Loader2, Pencil, Save, X, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

interface UserProfile {
    id: string;
    title: string | null;
    name: string | null;
    email: string;
    phone: string | null;
    image: string | null;
    activeRole: string | null;
    archived: boolean;
    organisation: { id: string; name: string; level: string } | null;
    userRoles?: Array<{ id: string; role: string; organisation: { id: string; name: string; level: string } }>;
    auditLogs?: Array<{ id: string; actionType: string; description: string; timestamp: string }>;
    createdAt: string;
    updatedAt: string;
}

function InfoTile({ label, children, fullWidth = false }: { label: string; children: React.ReactNode; fullWidth?: boolean }) {
    return (
        <div className={cn('p-3 rounded-xl border border-border bg-background/40', fullWidth && 'sm:col-span-2')}>
            <p className="text-[0.7rem] font-medium text-muted-foreground mb-1.5 uppercase tracking-[0.06em]">{label}</p>
            {children}
        </div>
    );
}

export default function ProfilePage() {
    const { data: session, update } = useSession();
    const router = useRouter();
    const [profile, setProfile] = useState<UserProfile | null>(null);
    const [loading, setLoading] = useState(true);
    const [editingPhone, setEditingPhone] = useState(false);
    const [saving, setSaving] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [error, setError] = useState('');
    const [success, setSuccess] = useState('');
    const [phone, setPhone] = useState('');

    useEffect(() => {
        if (!session) { router.push('/auth/login'); return; }
        fetchProfile();
    }, [session, router]);

    const fetchProfile = async () => {
        try {
            const res = await fetch('/api/profile');
            if (!res.ok) throw new Error('Failed to fetch profile');
            const data = await res.json();
            setProfile(data);
            setPhone(data.phone || '');
        } catch { setError('Failed to load profile'); }
        finally { setLoading(false); }
    };

    const handleSync = async () => {
        setSyncing(true);
        setError('');
        setSuccess('');
        try {
            const res = await fetch('/api/profile', { method: 'POST' });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Failed to sync profile');
            setProfile(data);
            setPhone(data.phone || '');
            setSuccess('Profile synced from FLC Directory.');
            await update();
        } catch (err: any) {
            setError(err.message || 'Failed to sync profile');
        } finally {
            setSyncing(false);
        }
    };

    const handleSavePhone = async () => {
        const trimmed = phone.trim();
        if (!trimmed) { setError('Phone number cannot be empty'); return; }
        setSaving(true);
        setError('');
        setSuccess('');
        try {
            const res = await fetch('/api/profile', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: trimmed }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Failed to update phone number');
            setProfile(data);
            setPhone(data.phone || '');
            setEditingPhone(false);
            setSuccess('Phone number updated and synced to the FLC Directory.');
        } catch (err: any) {
            setError(err.message || 'Failed to update phone number');
        } finally {
            setSaving(false);
        }
    };

    const handleCancel = () => {
        setPhone(profile?.phone || '');
        setEditingPhone(false);
        setError('');
    };

    if (loading) return <div className="flex justify-center items-center min-h-[60vh]"><Loader2 className="h-7 w-7 animate-spin text-muted-foreground" /></div>;
    if (!profile) return <div className="py-4 max-w-[720px] mx-auto"><Alert variant="destructive"><AlertDescription>Failed to load profile</AlertDescription></Alert></div>;

    const displayName = `${profile.title ? `${profile.title} ` : ''}${profile.name || 'No name set'}`;

    return (
        <div className="py-2 max-w-[720px] mx-auto">
            {error && <Alert variant="destructive" className="mb-3"><AlertDescription>{error}</AlertDescription></Alert>}
            {success && <Alert variant="success" className="mb-3"><AlertDescription>{success}</AlertDescription></Alert>}

            {/* Header */}
            <div className="flex items-start sm:items-end justify-between gap-4 flex-wrap mb-8 pb-6 border-b border-border">
                <div className="min-w-0 flex-1">
                    <p className="text-[0.6875rem] font-medium uppercase tracking-[0.10em] text-muted-foreground mb-0.5">Account</p>
                    <h1 className="text-[1.625rem] sm:text-[1.875rem] font-semibold tracking-[-0.025em] text-foreground">Profile</h1>
                    <p className="text-sm text-muted-foreground mt-0.75">Identity synced from the FLC Directory.</p>
                </div>
                <Button variant="outline" onClick={handleSync} disabled={syncing || saving}>
                    {syncing ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Syncing…</> : <><RefreshCw className="mr-1.5 h-4 w-4" />Sync from FLC</>}
                </Button>
            </div>

            {/* Profile card */}
            <div className="rounded-xl border border-border bg-card p-6">
                {/* Avatar */}
                <div className="text-center mb-6">
                    <Avatar className="w-28 h-28 mx-auto border border-border text-2xl font-semibold">
                        {profile.image && <AvatarImage src={profile.image} alt={displayName} />}
                        <AvatarFallback className="text-2xl font-semibold">
                            {profile.name?.[0]?.toUpperCase() || profile.email[0]?.toUpperCase()}
                        </AvatarFallback>
                    </Avatar>
                    <div className="flex items-center justify-center gap-2 mt-3">
                        <p className="text-xl font-semibold text-foreground">{displayName}</p>
                        {profile.archived && <Badge variant="warning">Archived</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                        Name, email, and photo are managed in the FLC Directory.
                    </p>
                </div>

                {/* Assignments */}
                {profile.userRoles && profile.userRoles.length > 0 && (
                    <div className="text-center mb-4">
                        {profile.userRoles.map((ur: any) => (
                            <p key={ur.id} className="text-sm font-semibold text-foreground">
                                {ur.organisation.name}
                            </p>
                        ))}
                    </div>
                )}

                {/* Info grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-6">
                    <InfoTile label="Full Name">
                        <p className="font-semibold text-foreground">{profile.name || '—'}</p>
                    </InfoTile>

                    <InfoTile label="Title">
                        <p className="font-semibold text-foreground">{profile.title || '—'}</p>
                    </InfoTile>

                    <InfoTile label="Phone Number" fullWidth>
                        {editingPhone ? (
                            <div className="flex flex-col gap-2">
                                <Input
                                    type="tel"
                                    value={phone}
                                    onChange={e => setPhone(e.target.value)}
                                    placeholder="e.g., 0241234567"
                                    className="h-9 text-sm"
                                    disabled={saving}
                                />
                                <p className="text-xs text-muted-foreground">
                                    Updates SMS transaction alerts and syncs to the FLC Identity Graph across FLC apps.
                                </p>
                                <div className="flex gap-2">
                                    <Button size="sm" onClick={handleSavePhone} disabled={saving}>
                                        {saving ? <><Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />Saving…</> : <><Save className="mr-1.5 h-3.5 w-3.5" />Save</>}
                                    </Button>
                                    <Button size="sm" variant="outline" onClick={handleCancel} disabled={saving}>
                                        <X className="mr-1.5 h-3.5 w-3.5" />Cancel
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="flex items-center justify-between gap-3">
                                <div>
                                    <p className="font-semibold text-foreground">{profile.phone || '—'}</p>
                                    <p className="text-xs text-muted-foreground mt-0.5">
                                        Used for SMS transaction alerts & synced across FLC apps.
                                    </p>
                                </div>
                                <Button size="sm" variant="outline" onClick={() => { setError(''); setSuccess(''); setEditingPhone(true); }}>
                                    <Pencil className="mr-1.5 h-3.5 w-3.5" />Edit
                                </Button>
                            </div>
                        )}
                    </InfoTile>

                    <InfoTile label="Email Address" fullWidth>
                        <p className="font-semibold text-foreground">{profile.email}</p>
                    </InfoTile>

                    {profile.organisation && (
                        <InfoTile label="Church" fullWidth>
                            <p className="font-semibold text-foreground">{profile.organisation.name}</p>
                        </InfoTile>
                    )}
                </div>

                {/* User history */}
                <div>
                    <div className="flex items-center justify-between mb-3">
                        <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">User History</p>
                    </div>
                    {profile.auditLogs && profile.auditLogs.length > 0 ? (
                        <div className="flex flex-col gap-2">
                            {profile.auditLogs.map(log => (
                                <div key={log.id} className="flex items-start gap-3 rounded-lg border border-border bg-card px-3 py-2">
                                    <div className="w-2 h-2 rounded-full bg-primary mt-1.5 shrink-0" />
                                    <div>
                                        <p className="text-sm font-semibold text-foreground">{log.description || log.actionType}</p>
                                        <p className="text-xs text-muted-foreground">
                                            {new Date(log.timestamp).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                                        </p>
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <p className="text-sm text-muted-foreground text-center py-4">No user history available</p>
                    )}
                </div>
            </div>
        </div>
    );
}
