'use client';

import { useState, useEffect, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { Users, Plus, Loader2, ChevronRight, Pencil, UserRound } from 'lucide-react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { toast } from '@/lib/toast';
import { roleLabel } from '@/lib/labels';
import EmptyState from '@/components/ui/EmptyState';
import { StatusBadge, USER_STATUS } from '@/components/ui/status';
import { DetailGrid, RecordSheet, SheetSection } from '@/components/ui/record-sheet';
import { FilterPills, ListSkeleton, ListToolbar } from '@/components/ui/list-toolbar';
import { useUrlState } from '@/hooks/useUrlState';
import EditUserDialog from '@/components/EditUserDialog';
import GraphMemberPicker, { type PickerSelection } from '@/components/GraphMemberPicker';
import PageHeader from '@/components/ui/PageHeader';

function UsersPageContent() {
    const { data: session, update } = useSession();
    const router = useRouter();
    const searchParams = useSearchParams();
    const deptParam = searchParams?.get('dept');
    const showSuccess = (m: string) => toast.success(m);
    const showError = (m: string) => toast.error(m);
    const [tab, setTab] = useUrlState('status', 'active');
    const [openId, setOpenId] = useUrlState('id');

    const [users, setUsers] = useState<any[]>([]);
    const [organisations, setOrganisations] = useState<any[]>([]);
    const [open, setOpen] = useState(false);
    const [editDialogOpen, setEditDialogOpen] = useState(false);
    const [selectedUser, setSelectedUser] = useState<any>(null);
    const [selectedMember, setSelectedMember] = useState<PickerSelection | null>(null);
    const [loading, setLoading] = useState(true);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const [impersonatingUserId, setImpersonatingUserId] = useState<string | null>(null);

    useEffect(() => {
        if (session?.user?.role) {
            const leaderRoles = ['DENOMINATION_LEADER', 'OVERSIGHT_LEADER', 'CAMPUS_LEADER', 'STREAM_LEADER', 'COUNCIL_LEADER'];
            if (leaderRoles.includes(session.user.role)) router.push('/dashboard');
        }
    }, [session, router]);

    useEffect(() => { fetchUsers(); fetchOrganisations(); }, [session, deptParam]);

    const fetchUsers = async () => {
        setLoading(true);
        try {
            const res = await fetch('/api/users');
            if (res.ok) {
                const data = await res.json();
                setUsers(deptParam ? data.filter((u: any) => u.organisationId === deptParam) : data);
            }
        } finally { setLoading(false); }
    };

    const fetchOrganisations = async () => {
        const res = await fetch('/api/organisations?all=true');
        if (res.ok) setOrganisations(await res.json());
    };

    const handleDelete = async (id: string) => {
        const res = await fetch(`/api/users/${id}`, { method: 'DELETE' });
        if (res.ok) { showSuccess('User deleted'); setOpenId(null); fetchUsers(); }
        else { const d = await res.json(); showError(d.error || 'Failed to delete user'); throw new Error(d.error); }
    };

    const handleArchive = async (user: any) => {
        const res = await fetch(`/api/users/${user.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: !user.archived }) });
        if (res.ok) { showSuccess(user.archived ? 'User restored' : 'User archived'); fetchUsers(); }
        else { const d = await res.json(); showError(d.error || 'Failed'); throw new Error(d.error); }
    };

    const handleImpersonate = async (user: any) => {
        if (impersonatingUserId) return;
        setImpersonatingUserId(user.id);
        try {
            const res = await fetch('/api/admin/impersonate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: user.id }) });
            if (!res.ok) { const d = await res.json(); throw new Error(d.error || 'Failed to start impersonation'); }
            await update({ impersonateUserId: user.id });
            await new Promise(r => setTimeout(r, 200));
            window.location.replace('/dashboard');
        } catch (err: any) { showError(err.message || 'Failed to start impersonation'); setImpersonatingUserId(null); }
    };

    const handleImport = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedMember || selectedMember.type !== 'graph') {
            setError('Please select a member from the FLC Directory.');
            return;
        }
        setSubmitting(true);
        setError('');
        try {
            const res = await fetch('/api/users', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    graphMemberId: selectedMember.member.id,
                    email: selectedMember.member.email,
                }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Failed to add user from FLC Directory');
            setOpen(false);
            setSelectedMember(null);
            showSuccess(data?.alreadyExisted ? 'User synced from FLC Directory' : 'User added from FLC Directory');
            fetchUsers();
        } catch (err: any) {
            setError(err.message);
            showError(err.message);
        } finally {
            setSubmitting(false);
        }
    };

    const adminRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];
    const canCreateUsers = session?.user?.role && adminRoles.includes(session.user.role);
    const isSuperAdmin = session?.user?.role === 'SUPERADMIN' && !session?.user?.isImpersonating;

    const churchOf = (u: any) => u.userRoles?.[0]?.organisation?.name || u.organisation?.name || 'No church';
    const activeTab = tab === 'archived' ? 'archived' : 'active';
    const counts = { active: users.filter(u => !u.archived).length, archived: users.filter(u => u.archived).length };
    const q = searchQuery.trim().toLowerCase();
    const filteredUsers = users
        .filter(u => (activeTab === 'archived') === !!u.archived)
        .filter(u => !q || [u.name, u.email, u.phone, churchOf(u)].some((v: string | undefined) => v?.toLowerCase().includes(q)));
    const openUser = users.find(u => u.id === openId) ?? null;

    return (
        <div>
            <PageHeader
                eyebrow="People"
                title="Users"
                subtitle="Everyone with a role in the churches you oversee."
                actions={canCreateUsers && (
                    <Button className="rounded-full" onClick={() => { setError(''); setSelectedMember(null); setOpen(true); }}>
                        <Plus className="mr-1.5 h-4 w-4" />Add from FLC Directory
                    </Button>
                )}
            />

            <div className="mb-3 flex flex-col gap-3">
                <FilterPills
                    label="Status"
                    value={activeTab}
                    onChange={setTab}
                    options={[
                        { value: 'active', label: 'Active', count: counts.active },
                        { value: 'archived', label: 'Archived', count: counts.archived },
                    ]}
                />
                <ListToolbar
                    search={searchQuery}
                    onSearch={setSearchQuery}
                    placeholder="Search name, email, phone or church"
                    count={loading ? null : filteredUsers.length}
                    countLabel={filteredUsers.length === 1 ? 'person' : 'people'}
                />
            </div>

            {loading ? <ListSkeleton rows={6} /> : filteredUsers.length === 0 ? (
                <EmptyState
                    icon={<Users />}
                    title={q ? `Nobody matches “${searchQuery}”` : activeTab === 'archived' ? 'No archived users' : 'No users yet'}
                    description={q ? 'Try part of a name, an email, or a church.' : activeTab === 'archived' ? 'People you archive appear here and can be restored.' : 'Add people from the FLC Directory to assign them roles.'}
                    action={q ? <Button variant="outline" size="sm" className="rounded-full" onClick={() => setSearchQuery('')}>Clear search</Button>
                        : activeTab === 'active' && canCreateUsers ? <Button size="sm" className="rounded-full" onClick={() => { setError(''); setSelectedMember(null); setOpen(true); }}><Plus className="mr-1.5 h-4 w-4" />Add from FLC Directory</Button> : undefined}
                />
            ) : (
                <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card shadow-xs">
                    {filteredUsers.map(user => (
                        <li key={user.id}>
                            <button data-row onClick={() => setOpenId(user.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40">
                                <Avatar className="size-9 shrink-0 border border-border">
                                    {user.image && <AvatarImage src={user.image} alt="" />}
                                    <AvatarFallback className="text-xs font-semibold">{user.name?.[0]?.toUpperCase() || 'U'}</AvatarFallback>
                                </Avatar>
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm font-medium text-foreground">{user.title ? `${user.title} ` : ''}{user.name || 'Unnamed user'}</span>
                                    <span className="block truncate text-xs text-muted-foreground">
                                        {churchOf(user)}{user.userRoles?.length > 1 ? ` · +${user.userRoles.length - 1} more` : ''}
                                    </span>
                                </span>
                                {user.userRoles?.[0]?.role && (
                                    <span className="hidden shrink-0 rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground sm:inline">{roleLabel(user.userRoles[0].role)}</span>
                                )}
                                <ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />
                            </button>
                        </li>
                    ))}
                </ul>
            )}

            <RecordSheet
                open={!!openUser}
                onClose={() => setOpenId(null)}
                title={openUser ? `${openUser.title ? `${openUser.title} ` : ''}${openUser.name || 'Unnamed user'}` : ''}
                badges={openUser && <StatusBadge map={USER_STATUS} status={openUser.archived ? 'ARCHIVED' : 'ACTIVE'} />}
                description={openUser?.email}
                actions={openUser ? (
                    <>
                        {canCreateUsers && (
                            <Button className="flex-1 rounded-full" onClick={() => { setSelectedUser(openUser); setEditDialogOpen(true); }}>
                                <Pencil className="mr-1.5 h-4 w-4" />Edit
                            </Button>
                        )}
                        <Button variant="outline" className="flex-1 rounded-full" onClick={() => router.push(`/users/${openUser.id}`)}>
                            <UserRound className="mr-1.5 h-4 w-4" />Full profile
                        </Button>
                        {isSuperAdmin && !openUser.archived && openUser.id !== session?.user?.id && (
                            <Button variant="outline" className="rounded-full border-warning/30 text-warning hover:bg-warning/10" disabled={!!impersonatingUserId} onClick={() => handleImpersonate(openUser)}>
                                {impersonatingUserId === openUser.id ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Starting…</> : 'Impersonate'}
                            </Button>
                        )}
                    </>
                ) : undefined}
            >
                {openUser && (
                    <>
                        <div className="flex items-center gap-4">
                            <Avatar className="size-16 border border-border">
                                {openUser.image && <AvatarImage src={openUser.image} alt="" />}
                                <AvatarFallback className="text-xl font-semibold">{openUser.name?.[0]?.toUpperCase() || 'U'}</AvatarFallback>
                            </Avatar>
                            <DetailGrid className="flex-1" items={[
                                { label: 'Phone', value: openUser.phone || '—' },
                                { label: 'Email', value: openUser.email },
                            ]} />
                        </div>
                        <SheetSection title={`Roles (${openUser.userRoles?.length ?? 0})`}>
                            {openUser.userRoles?.length ? (
                                <ul className="divide-y divide-border rounded-xl border border-border">
                                    {openUser.userRoles.map((ur: any) => (
                                        <li key={ur.id} className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm">
                                            <span className="min-w-0 truncate text-foreground">{ur.organisation?.name}</span>
                                            <span className="shrink-0 text-xs text-muted-foreground">{roleLabel(ur.role)}</span>
                                        </li>
                                    ))}
                                </ul>
                            ) : <p className="text-sm text-muted-foreground">No roles yet. Open their church or account to assign one.</p>}
                        </SheetSection>
                        <SheetSection title="Account">
                            <DetailGrid items={[
                                { label: 'Added', value: openUser.createdAt ? new Date(openUser.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '' },
                                { label: 'Last updated', value: openUser.updatedAt ? new Date(openUser.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '' },
                            ]} />
                        </SheetSection>
                    </>
                )}
            </RecordSheet>

            {/* Add from FLC Directory dialog */}
            <Dialog open={open} onOpenChange={v => { if (!v) { setSelectedMember(null); setError(''); } setOpen(v); }}>
                <DialogContent className="max-w-sm">
                    <DialogHeader><DialogTitle>Add from FLC Directory</DialogTitle></DialogHeader>
                    <form onSubmit={handleImport} className="flex flex-col gap-4">
                        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
                        <p className="text-xs text-muted-foreground">
                            Search First Love Center members with an email address. Users sign in with their FLC account password.
                        </p>
                        <GraphMemberPicker
                            value={selectedMember}
                            onChange={(val) => {
                                setSelectedMember(val);
                                setError('');
                            }}
                            graphOnly
                            placeholder="Search name or email…"
                        />
                        {selectedMember?.type === 'graph' && (
                            <div className="flex items-center gap-3 rounded-xl border border-border bg-muted/20 p-3">
                                <Avatar className="size-12 border border-border shrink-0">
                                    {selectedMember.member.image && <AvatarImage src={selectedMember.member.image} alt="" />}
                                    <AvatarFallback className="text-base font-semibold">
                                        {selectedMember.member.fullName[0]?.toUpperCase() || 'U'}
                                    </AvatarFallback>
                                </Avatar>
                                <div className="min-w-0 flex-1">
                                    <p className="truncate text-sm font-semibold text-foreground">
                                        {selectedMember.member.title ? `${selectedMember.member.title} ` : ''}
                                        {selectedMember.member.fullName}
                                    </p>
                                    <p className="truncate text-xs text-muted-foreground">{selectedMember.member.email}</p>
                                    <p className="truncate text-xs text-muted-foreground">{selectedMember.member.phone || 'No phone number'}</p>
                                </div>
                            </div>
                        )}
                        <DialogFooter>
                            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={submitting}>Cancel</Button>
                            <Button type="submit" disabled={submitting || !selectedMember}>
                                {submitting ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Adding…</> : 'Add to CI Office'}
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>

            <EditUserDialog
                open={editDialogOpen}
                onClose={() => setEditDialogOpen(false)}
                user={selectedUser}
                organisations={organisations}
                onSave={() => { showSuccess('User updated'); fetchUsers(); }}
                onDelete={handleDelete}
                onArchive={handleArchive}
                currentUserId={session?.user?.id}
                currentUserRole={session?.user?.role}
            />
        </div>
    );
}

export default function UsersPage() {
    return (
        <Suspense fallback={<ListSkeleton rows={6} />}>
            <UsersPageContent />
        </Suspense>
    );
}
