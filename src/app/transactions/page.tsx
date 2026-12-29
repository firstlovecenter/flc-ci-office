'use client';

import { useState, useEffect, Suspense, useMemo } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { Plus, Pencil, Trash2, Paperclip, Receipt, TrendingUp, Wallet, ArrowLeftRight, ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { useSession } from 'next-auth/react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { cn, formatCurrency, isWeekLocked } from '@/lib/utils';
import { isBankAccount } from '@/lib/org-model';
import { formatMoney } from '@/lib/format-money';
import { APP_CURRENCY } from '@/lib/currency-constants';
import { TOTALS_IN_LABEL, TOTALS_OUT_LABEL, BALANCE_LABEL } from '@/lib/labels';
import { runningBalances, canShowRunningBalance } from '@/lib/ledger';
import { toast } from '@/lib/toast';
import { refreshPendingCounts } from '@/lib/pending-counts';
import PageHeader from '@/components/ui/PageHeader';
import { StatusBadge, TRANSACTION_STATUS, TRANSACTION_TYPE } from '@/components/ui/status';
import { DetailGrid, RecordSheet, SheetSection } from '@/components/ui/record-sheet';
import { FilterPills, ListSkeleton, ListToolbar } from '@/components/ui/list-toolbar';
import { useUrlState } from '@/hooks/useUrlState';
import { useWithdrawalEligibility } from '@/hooks/useWithdrawalEligibility';
import { canCancelRequest, displayStatus } from '@/lib/cancel-request';
import { buildStatementCsv, csvDate } from '@/lib/csv';
import EditTransactionDialog from '@/components/EditTransactionDialog';
import NewTransactionDialog from '@/components/NewTransactionDialog';
import ReceiptUpload from '@/components/ReceiptUpload';
import WaiveReceiptDialog from '@/components/WaiveReceiptDialog';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import EmptyState from '@/components/ui/EmptyState';

type TransactionWithDetails = {
    id: string; description: string; amount: number; currencyId?: string | null;
    type: 'INCOME' | 'EXPENSE'; status: 'PENDING' | 'APPROVED' | 'REJECTED'; cancelledAt?: string | null; isCharge?: boolean;
    weekLocked?: boolean; locked?: boolean; weekNumber?: number; year?: number;
    organisationId: string; userId: string;
    organisation: { id: string; name: string; level: string };
    user: { id: string; name: string; email: string };
    files: { id: string; fileName: string; fileUrl: string; fileMime: string; fileSize: number | null; uploadedAt: string; uploadedBy: string; uploader?: { id: string; name: string | null; email: string } }[];
    currency?: { id: string; code: string; symbol: string; name: string } | null;
    transferId?: string | null;
    transferDirection?: 'OUT' | 'IN' | null;
    receiptWaived?: boolean;
    receiptWaivedAt?: string | null;
    receiptWaivedReason?: string | null;
    receiptWaivedByUser?: { id: string; name: string | null; email: string } | null;
    amountInBase?: number;
    createdAt: string; updatedAt: string;
};

function SummaryCard({ title, value, symbol, Icon, colorClass }: { title: string; value: string; symbol?: string; Icon: React.ElementType; colorClass: string }) {
    return (
        <div className="rounded-xl border border-border bg-card p-4">
            <div className="flex items-center gap-2 mb-2">
                <Icon className={cn('h-4 w-4', colorClass)} />
                <p className="text-xs font-medium uppercase tracking-[0.07em] text-muted-foreground">{title}</p>
            </div>
            <p className={cn('text-[1.375rem] font-bold tabular-nums tracking-tight', colorClass)}>
                {symbol && <span className="text-sm font-medium text-muted-foreground mr-0.5">{symbol}</span>}
                {value}
            </p>
        </div>
    );
}

function TransactionsPageContent() {
    const { data: session } = useSession();
    const router = useRouter();
    const searchParams = useSearchParams();
    const deptParam = searchParams?.get('dept');
    // The create form is URL-driven so the four entry points remain deep links
    // and the browser back button closes it.
    const newParam = searchParams?.get('new');

    const [transactions, setTransactions] = useState<TransactionWithDetails[]>([]);
    const [summary, setSummary] = useState({ income: '0', expense: '0', balance: '0' });
    const [organisation, setOrganisation] = useState<{ name: string; level: string } | null>(null);
    const [loading, setLoading] = useState(true);
    const [searchTerm, setSearchTerm] = useState(searchParams?.get('search') || '');
    // Filters and the open entry live in the URL so a view can be linked to.
    const [typeFilter, setTypeFilter] = useUrlState('type', 'ALL');
    const [approvalFilter, setApprovalFilter] = useUrlState('status', 'ALL');
    const [openId, setOpenId] = useUrlState('id');
    const [editDialog, setEditDialog] = useState<{ open: boolean; transaction: TransactionWithDetails | null }>({ open: false, transaction: null });
    const [receiptDialog, setReceiptDialog] = useState<{ open: boolean; transactionId: string | null }>({ open: false, transactionId: null });
    const [waiveDialog, setWaiveDialog] = useState<{ open: boolean; transactionId: string | null }>({ open: false, transactionId: null });
    const [deleteDialog, setDeleteDialog] = useState<{ open: boolean; transaction: TransactionWithDetails | null }>({ open: false, transaction: null });
    const [cancelDialog, setCancelDialog] = useState<{ open: boolean; transaction: TransactionWithDetails | null }>({ open: false, transaction: null });
    const [debouncedSearch, setDebouncedSearch] = useState('');
    const [page, setPage] = useState(1);
    const [pageSize] = useState(50);
    const [totalCount, setTotalCount] = useState(0);
    // Balance carried in from entries older than this page, supplied by the API.
    const [openingBalance, setOpeningBalance] = useState(0);

    const isSuperAdmin = session?.user?.role === 'SUPERADMIN';
    const isAdmin = session?.user?.role && ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'].includes(session.user.role);
    // Any admin role may attach receipts within their organisational scope. The
    // transaction list is already scoped server-side, so a visible approved
    // expense is one this admin is allowed to act on (the API re-checks too).
    /** Who entered a transaction, or null for the system administrator's entries. */
    const requesterName = (tx: TransactionWithDetails) =>
        tx.user?.email === 'skaduteye@gmail.com' ? null : tx.user?.name || tx.user?.email || null;
    const canUploadReceiptAsAdmin = session?.user?.role === 'SUPERADMIN' || session?.user?.role?.endsWith('_ADMIN') || false;
    const isLeader = session?.user?.role?.includes('LEADER') || false;
    const baseCurrency = APP_CURRENCY;
    const eligibility = useWithdrawalEligibility();

    const newOpen = newParam === '1' || newParam === 'expense' || newParam === 'income';
    const newDefaultType = newParam === 'expense' ? 'EXPENSE' : newParam === 'income' ? 'INCOME' : null;

    const setNewOpen = (open: boolean, type?: 'expense' | 'income') => {
        const params = new URLSearchParams(searchParams?.toString() ?? '');
        if (open) params.set('new', type ?? '1');
        else params.delete('new');
        const qs = params.toString();
        router.replace(qs ? `/transactions?${qs}` : '/transactions', { scroll: false });
    };

    useEffect(() => {
        fetchTransactions(); fetchSummary();
        if (deptParam) fetchOrganisation();
        const onVisible = () => { if (document.visibilityState === 'visible') { fetchTransactions(); fetchSummary(); } };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [deptParam, session?.user?.role, page, typeFilter, approvalFilter, debouncedSearch]);

    // Any filter change invalidates the current page offset.
    useEffect(() => { setPage(1); }, [typeFilter, approvalFilter, debouncedSearch, deptParam]);

    // Debounce so typing does not fire a request per keystroke.
    useEffect(() => {
        const t = setTimeout(() => setDebouncedSearch(searchTerm), 300);
        return () => clearTimeout(t);
    }, [searchTerm]);

    const fetchOrganisation = async () => { try { const r = await fetch(`/api/organisations/${deptParam}`); if (r.ok) setOrganisation(await r.json()); } catch {} };
    const fetchTransactions = async () => {
        try {
            const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
            if (deptParam) params.set('organisationId', deptParam);
            if (typeFilter !== 'ALL') params.set('type', typeFilter);
            if (approvalFilter !== 'ALL') params.set('status', approvalFilter);
            if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim());
            const r = await fetch(`/api/transactions?${params}`, { cache: 'no-store' });
            if (r.ok) {
                const d = await r.json();
                setTransactions(d.items ?? []);
                setTotalCount(d.total ?? 0);
                setOpeningBalance(Number(d.openingBalance ?? 0));
            }
        } catch {} finally { setLoading(false); }
    };
    const fetchSummary = async () => { try { const url = deptParam ? `/api/transactions/summary?organisationId=${deptParam}` : '/api/transactions/summary'; const r = await fetch(url, { cache: 'no-store' }); if (r.ok) { const d = await r.json(); setSummary({ income: String(d.income ?? '0'), expense: String(d.expense ?? '0'), balance: String(d.balance ?? '0') }); } } catch {} };

    const performDelete = async (id: string) => {
        try {
            const r = await fetch(`/api/transactions/${id}`, { method: 'DELETE' });
            if (r.ok) { toast.success('Entry deleted'); setOpenId(null); fetchTransactions(); fetchSummary(); refreshPendingCounts(); }
            else { const d = await r.json(); toast.error(d.error || 'Couldn’t delete this entry'); }
        } catch { toast.error('Couldn’t delete this entry'); }
    };

    const performCancel = async (id: string) => {
        try {
            const r = await fetch(`/api/transactions/${id}/cancel`, { method: 'POST' });
            if (r.ok) { toast.success('Request cancelled'); setOpenId(null); fetchTransactions(); fetchSummary(); eligibility.refresh(); refreshPendingCounts(); }
            else { const d = await r.json().catch(() => ({})); toast.error(d.error || 'Couldn’t cancel this request'); fetchTransactions(); }
        } catch { toast.error('Couldn’t cancel this request'); }
    };

    const canEditTransaction = (tx: TransactionWithDetails) => {
        if (!isAdmin) return false;
        if (tx.locked && !isSuperAdmin) return false;
        const oversightAndAbove = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN'];
        if (tx.weekNumber && tx.year && isWeekLocked(tx.weekNumber, tx.year) && !(session?.user?.role && oversightAndAbove.includes(session.user.role))) return false;
        return true;
    };

    // Filtering and ordering are server-side now, so the page is the result.
    const filteredTransactions = transactions;

    // Anchored on the API's opening balance for this page, never on the account
    // total — see lib/ledger.ts for why that distinction matters.
    const runningBalanceMeaningful = canShowRunningBalance({
        type: typeFilter,
        status: approvalFilter,
        search: debouncedSearch,
    });

    const runningBalanceById = useMemo(
        () => runningBalances(transactions, openingBalance),
        [transactions, openingBalance],
    );

    const openTx = transactions.find(t => t.id === openId) ?? null;

    const [exporting, setExporting] = useState(false);
    const exportCsv = async () => {
        setExporting(true);
        try {
            const params = new URLSearchParams({ status: 'APPROVED', export: 'true' });
            if (deptParam) params.set('organisationId', deptParam);
            if (typeFilter !== 'ALL') params.set('type', typeFilter);
            if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim());
            const r = await fetch(`/api/transactions?${params}`, { cache: 'no-store' });
            if (!r.ok) throw new Error('Export failed');
            const data = await r.json();
            const rows: TransactionWithDetails[] = Array.isArray(data) ? data : (data.items ?? []);
            // Oldest first so the running balance accumulates forward.
            const sorted = [...rows].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
            const csv = buildStatementCsv({
                entries: sorted.map(tx => ({
                    date: csvDate(tx.createdAt),
                    description: tx.description,
                    organisationName: tx.organisation.name,
                    amount: Number(tx.amountInBase ?? tx.amount),
                    type: tx.type,
                })),
                openingBalance: 0,
                currencyCode: baseCurrency.code,
                accountLabel: organisation?.name ?? 'Account',
            });
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            const dateStamp = new Date().toISOString().split('T')[0];
            const accountSlug = organisation?.name
                ? organisation.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
                : 'transactions';
            a.download = `${accountSlug}-${dateStamp}.csv`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 100);
        } catch {
            toast.error('Export failed — try again');
        } finally {
            setExporting(false);
        }
    };

    const balance = Number(summary.balance);
    const balanceColor = balance < 0 ? 'text-destructive' : balance < 5000 ? 'text-warning' : 'text-success';
    const fmtAmt = (tx: TransactionWithDetails) => formatCurrency(Number(tx.amountInBase || tx.amount), baseCurrency.code, baseCurrency.symbol);

    return (
        <div>
            <PageHeader
                eyebrow="Ledger"
                title={organisation?.name || 'Transaction history'}
                subtitle={organisation
                    ? (isBankAccount(organisation.level) ? 'Entries on this bank account.' : 'Including related churches.')
                    : 'Every entry, recorded and reconciled.'}
                actions={(
                    // Gated at the trigger: a blocked leader is told why up front
                    // instead of opening a form only to be refused on submit.
                    <div className="flex flex-col items-start gap-1.5 sm:items-end">
                        <Button className="rounded-full" disabled={eligibility.loading || !eligibility.canSubmit} onClick={() => setNewOpen(true, isLeader ? 'expense' : undefined)}>
                            <Plus className="mr-1.5 h-4 w-4" />
                            {isLeader ? 'Request withdrawal' : 'New transaction'}
                        </Button>
                        {!eligibility.loading && eligibility.reason && (
                            <p className="max-w-[260px] text-xs font-medium text-warning sm:text-right">{eligibility.reason}</p>
                        )}
                    </div>
                )}
            />

            {/* Summary */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3 mb-5 sm:mb-6">
                <div className="col-span-2 sm:col-span-1">
                    <SummaryCard title={BALANCE_LABEL} value={Number(summary.balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} symbol={baseCurrency.symbol} Icon={Wallet} colorClass={balanceColor} />
                </div>
                <SummaryCard title={TOTALS_IN_LABEL} value={Number(summary.income).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} symbol={baseCurrency.symbol} Icon={TrendingUp} colorClass="text-success" />
                <SummaryCard title={TOTALS_OUT_LABEL} value={Number(summary.expense).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} symbol={baseCurrency.symbol} Icon={TrendingUp} colorClass="text-destructive" />
            </div>

            <div className="mb-3 flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <FilterPills
                        label="Status"
                        value={approvalFilter}
                        onChange={setApprovalFilter}
                        options={[
                            { value: 'ALL', label: 'All' },
                            { value: 'PENDING', label: 'Pending' },
                            { value: 'APPROVED', label: 'Approved' },
                            { value: 'REJECTED', label: 'Declined' },
                            { value: 'CANCELLED', label: 'Cancelled' },
                        ]}
                    />
                    <span aria-hidden className="hidden h-5 w-px bg-border sm:block" />
                    <FilterPills
                        label="Type"
                        value={typeFilter}
                        onChange={setTypeFilter}
                        options={[
                            { value: 'ALL', label: 'All types' },
                            { value: 'INCOME', label: 'Deposits' },
                            { value: 'EXPENSE', label: 'Withdrawals' },
                        ]}
                    />
                </div>
                <ListToolbar
                    search={searchTerm}
                    onSearch={setSearchTerm}
                    placeholder="Search descriptions"
                    count={loading ? null : totalCount}
                    countLabel={totalCount === 1 ? 'entry' : 'entries'}
                    actions={
                        <Button variant="outline" size="sm" className="rounded-full" disabled={exporting || loading} onClick={exportCsv}>
                            <Download className="mr-1.5 h-3.5 w-3.5" />
                            {exporting ? 'Exporting…' : 'Export CSV'}
                        </Button>
                    }
                />
            </div>

            {loading ? (
                <ListSkeleton rows={6} />
            ) : (
                <>
                    {/* Mobile */}
                    <div className="md:hidden flex flex-col gap-2">
                        {filteredTransactions.map(tx => (
                            <button key={tx.id} onClick={() => setOpenId(tx.id)}
                                className={cn('w-full text-left rounded-xl border border-border bg-card px-4 py-3 hover:bg-muted/10 transition-colors',
                                    tx.status === 'PENDING' && 'border-warning/30 bg-warning/5',
                                    displayStatus(tx) === 'REJECTED' && 'border-destructive/30 bg-destructive/5 opacity-70',
                                    displayStatus(tx) === 'CANCELLED' && 'opacity-60',
                                )}>
                                <div className="flex justify-between items-center gap-2">
                                    <div className="min-w-0 flex-1">
                                        <p className="font-semibold text-foreground truncate text-sm">{tx.description}</p>
                                        <p className="text-xs text-primary font-medium mt-0.5">{tx.organisation.name}</p>
                                        <p className="text-xs text-muted-foreground truncate">{new Date(tx.createdAt).toLocaleDateString()}{requesterName(tx) && ` · ${requesterName(tx)}`}</p>
                                    </div>
                                    <div className="text-right shrink-0">
                                        <p className={cn('font-bold text-sm', tx.type === 'INCOME' ? 'text-success' : 'text-destructive')}>
                                            {tx.type === 'INCOME' ? '+' : '−'}{fmtAmt(tx)}
                                        </p>
                                        <StatusBadge map={TRANSACTION_STATUS} status={displayStatus(tx)} className="mt-0.5 text-[0.65rem]" />
                                    </div>
                                </div>
                            </button>
                        ))}
                        {filteredTransactions.length === 0 && (
                            <EmptyState bare icon={<Receipt />} title="No transactions found"
                                description={searchTerm || typeFilter !== 'ALL' || approvalFilter !== 'ALL' ? 'No entries match the current filters.' : 'Nothing has been recorded on this account yet.'}
                                action={(searchTerm || typeFilter !== 'ALL' || approvalFilter !== 'ALL') ? <Button variant="outline" size="sm" onClick={() => { setSearchTerm(''); setTypeFilter(null); setApprovalFilter(null); }}>Clear filters</Button> : undefined} />
                        )}
                    </div>

                    {/* Desktop table */}
                    <div className="hidden md:block rounded-2xl border border-border bg-card overflow-hidden shadow-xs">
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="bg-muted/30">
                                        {['Date', 'Description', 'Debit', 'Credit', 'Balance', ...(isAdmin ? ['Actions'] : [])].map(h => (
                                            <th key={h} className={cn('px-4 py-3 text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground whitespace-nowrap', h === 'Debit' || h === 'Credit' || h === 'Balance' || h === 'Actions' ? 'text-right' : 'text-left')}>{h}</th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredTransactions.map(tx => {
                                        const runBalance = runningBalanceById.get(tx.id) ?? 0;
                                        return (
                                            <tr key={tx.id} onClick={() => setOpenId(tx.id)}
                                                className={cn('border-t border-border cursor-pointer hover:bg-muted/10 transition-colors',
                                                    tx.status === 'PENDING' && 'bg-warning/5',
                                                    displayStatus(tx) === 'REJECTED' && 'bg-destructive/5 opacity-70',
                                                    displayStatus(tx) === 'CANCELLED' && 'opacity-60',
                                                )}>
                                                <td className="px-4 py-2.5">
                                                    <p className="font-semibold text-foreground">{new Date(tx.createdAt).toLocaleDateString()}</p>
                                                    <p className="text-xs text-muted-foreground">{new Date(tx.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
                                                </td>
                                                <td className="px-4 py-2.5">
                                                    <p className="font-semibold text-foreground">{tx.description}</p>
                                                    <div className="flex flex-wrap items-center gap-1 mt-0.5">
                                                        {!isLeader && <p className="text-xs text-muted-foreground">{tx.organisation.name}</p>}
                                                        {tx.transferId && (
                                                            <Badge variant="outline" className="h-4 text-[0.6rem] gap-0.5">
                                                                <ArrowLeftRight className="h-2.5 w-2.5" />
                                                                {tx.transferDirection === 'OUT' ? 'Transfer out' : 'Transfer in'}
                                                            </Badge>
                                                        )}
                                                        {tx.files?.length > 0 && <Badge variant="outline" className="h-4 text-[0.6rem] gap-0.5"><Paperclip className="h-2.5 w-2.5" />Receipt</Badge>}
                                                    </div>
                                                    {requesterName(tx) && <p className="text-xs text-muted-foreground">{tx.type === 'EXPENSE' ? 'Requested by' : 'By'} {requesterName(tx)}</p>}
                                                </td>
                                                <td className="px-4 py-2.5 text-right font-bold text-destructive">{tx.type === 'EXPENSE' && tx.status === 'APPROVED' ? fmtAmt(tx) : '—'}</td>
                                                <td className="px-4 py-2.5 text-right font-bold text-success">{tx.type === 'INCOME' && tx.status === 'APPROVED' ? fmtAmt(tx) : '—'}</td>
                                                <td className={cn('px-4 py-2.5 text-right font-bold', !runningBalanceMeaningful ? 'text-muted-foreground' : runBalance >= 0 ? 'text-success' : 'text-destructive')}>
                                                    {runningBalanceMeaningful
                                                        ? formatCurrency(runBalance, baseCurrency.code, baseCurrency.symbol)
                                                        : <span title="Running balance is only shown on the unfiltered ledger">—</span>}
                                                </td>
                                                {isAdmin && (
                                                    <td className="px-4 py-2.5">
                                                        <div className="flex gap-1 justify-end" onClick={e => e.stopPropagation()}>
                                                            {canEditTransaction(tx) && (
                                                                <button onClick={() => setEditDialog({ open: true, transaction: tx })} className="p-1 rounded text-primary hover:bg-primary/10 transition-colors" title="Edit"><Pencil className="h-3.5 w-3.5" /></button>
                                                            )}
                                                            {isSuperAdmin && (
                                                                <button onClick={() => setDeleteDialog({ open: true, transaction: tx })} className="p-1 rounded text-destructive hover:bg-destructive/10 transition-colors" title="Delete"><Trash2 className="h-3.5 w-3.5" /></button>
                                                            )}
                                                        </div>
                                                    </td>
                                                )}
                                            </tr>
                                        );
                                    })}
                                    {filteredTransactions.length === 0 && (
                                        <tr><td colSpan={isAdmin ? 6 : 5}>
                                            <EmptyState bare icon={<Receipt />} title="No transactions found"
                                                description={searchTerm || typeFilter !== 'ALL' || approvalFilter !== 'ALL' ? 'No entries match the current filters.' : 'Nothing has been recorded on this account yet.'}
                                                action={(searchTerm || typeFilter !== 'ALL' || approvalFilter !== 'ALL') ? <Button variant="outline" size="sm" onClick={() => { setSearchTerm(''); setTypeFilter(null); setApprovalFilter(null); }}>Clear filters</Button> : undefined} />
                                        </td></tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </>
            )}

            {!loading && totalCount > pageSize && (
                <div className="flex items-center justify-between gap-3 mt-4 flex-wrap">
                    <p className="text-xs text-muted-foreground tabular-nums">
                        Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, totalCount)} of {totalCount.toLocaleString()}
                    </p>
                    <div className="flex items-center gap-2">
                        <Button variant="outline" size="sm" disabled={page === 1}
                            onClick={() => { setPage(p => Math.max(1, p - 1)); setLoading(true); }}>
                            <ChevronLeft className="h-4 w-4 mr-1" />Newer
                        </Button>
                        <span className="text-xs text-muted-foreground tabular-nums min-w-[70px] text-center">
                            Page {page} of {Math.max(1, Math.ceil(totalCount / pageSize))}
                        </span>
                        <Button variant="outline" size="sm" disabled={page >= Math.ceil(totalCount / pageSize)}
                            onClick={() => { setPage(p => p + 1); setLoading(true); }}>
                            Older<ChevronRight className="h-4 w-4 ml-1" />
                        </Button>
                    </div>
                </div>
            )}

            {/* Details beside the list */}
            <RecordSheet
                open={!!openTx}
                onClose={() => setOpenId(null)}
                title={openTx?.description ?? ''}
                badges={openTx && <StatusBadge map={TRANSACTION_STATUS} status={displayStatus(openTx)} />}
                description={openTx ? `${openTx.organisation?.name} · ${new Date(openTx.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : undefined}
                actions={openTx && (canCancelRequest(openTx, session?.user?.id) || (isAdmin && (canEditTransaction(openTx) || isSuperAdmin))) ? (
                    <>
                        {canCancelRequest(openTx, session?.user?.id) && (
                            <Button variant="outline" className="flex-1 rounded-full border-destructive/30 text-destructive hover:bg-destructive/10" onClick={() => setCancelDialog({ open: true, transaction: openTx })}>Cancel request</Button>
                        )}
                        {isAdmin && canEditTransaction(openTx) && (
                            <Button variant="outline" className="flex-1 rounded-full" onClick={() => setEditDialog({ open: true, transaction: openTx })}><Pencil className="mr-1.5 h-4 w-4" />Edit</Button>
                        )}
                        {isAdmin && isSuperAdmin && (
                            <Button variant="outline" className="rounded-full border-destructive/30 text-destructive hover:bg-destructive/10" onClick={() => setDeleteDialog({ open: true, transaction: openTx })}><Trash2 className="mr-1.5 h-4 w-4" />Delete</Button>
                        )}
                    </>
                ) : undefined}
            >
                {openTx && (() => {
                    const tx = openTx;
                    const receipts = tx.files || [];
                    const hasReceipt = receipts.length > 0;
                    const isOwner = session?.user?.id === tx.userId;
                    // A missing receipt blocks every holder, so any of them may add it.
                    const isCoHolder = session?.user?.role === 'COUNCIL_LEADER'
                        && session.user.activeUserRole?.organisationId === tx.organisationId;
                    const canUpload = tx.status === 'APPROVED' && !tx.receiptWaived && (isOwner || isCoHolder || canUploadReceiptAsAdmin);
                    // Only the approving admin (not the requester) may waive the receipt requirement.
                    const canWaive = tx.status === 'APPROVED' && !hasReceipt && !tx.receiptWaived && canUploadReceiptAsAdmin;
                    const balanceAfter = runningBalanceMeaningful ? runningBalanceById.get(tx.id) : undefined;
                    return (
                        <>
                            <div className="rounded-2xl bg-secondary/60 p-4">
                                <p className="text-xs text-muted-foreground">Amount</p>
                                <p className={cn('text-2xl font-semibold tabular-nums tracking-tight', tx.type === 'INCOME' ? 'text-success' : 'text-foreground')}>
                                    {tx.type === 'INCOME' ? '+' : '−'}{fmtAmt(tx)}
                                </p>
                                {balanceAfter !== undefined && (
                                    <p className={cn('mt-1 text-sm font-medium tabular-nums', balanceAfter >= 0 ? 'text-success' : 'text-destructive')}>
                                        Balance after: {formatCurrency(balanceAfter, baseCurrency.code, baseCurrency.symbol)}
                                    </p>
                                )}
                                {canCancelRequest(tx, session?.user?.id) && (
                                    <p className="mt-1 text-xs text-muted-foreground">You can cancel this request until a manager approves or declines it.</p>
                                )}
                            </div>
                            <SheetSection title="Entry">
                                <DetailGrid items={[
                                    { label: 'Type', value: <StatusBadge map={TRANSACTION_TYPE} status={tx.type} /> },
                                    { label: 'Church', value: tx.organisation?.name },
                                    { label: 'Requested by', value: tx.user?.name },
                                    { label: 'Email', value: tx.user?.email },
                                    tx.transferId && { label: 'Transfer', value: tx.transferDirection === 'OUT' ? 'Transfer out' : 'Transfer in' },
                                    !!tx.weekNumber && { label: 'Week', value: `Week ${tx.weekNumber}, ${tx.year}${tx.locked ? ' · locked' : ''}` },
                                ]} />
                            </SheetSection>
                            {tx.type === 'EXPENSE' && !tx.isCharge && (
                                <SheetSection
                                    title={`Receipt${receipts.length > 1 ? 's' : ''}`}
                                    action={hasReceipt && canUpload ? (
                                        <Button variant="ghost" size="sm" className="h-7 rounded-full" onClick={() => setReceiptDialog({ open: true, transactionId: tx.id })}>
                                            <Paperclip className="mr-1 h-3.5 w-3.5" />Add
                                        </Button>
                                    ) : undefined}
                                >
                                    {hasReceipt ? (
                                        <div className="space-y-3">
                                            {receipts.map(receipt => (
                                                <div key={receipt.id}>
                                                    {receipt.fileMime?.startsWith('image/') ? (
                                                        <a href={receipt.fileUrl} target="_blank" rel="noopener noreferrer">
                                                            {/* eslint-disable-next-line @next/next/no-img-element */}
                                                            <img src={receipt.fileUrl} alt={receipt.fileName} className="max-h-[240px] max-w-full cursor-zoom-in rounded-xl border border-border" />
                                                        </a>
                                                    ) : (
                                                        <a href={receipt.fileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                                                            <Paperclip className="h-3.5 w-3.5" />{receipt.fileName}
                                                        </a>
                                                    )}
                                                    <p className="mt-1 text-xs text-muted-foreground">
                                                        Uploaded by {receipt.uploader?.name || receipt.uploader?.email || 'unknown'} · {new Date(receipt.uploadedAt).toLocaleString()}{receipt.fileSize ? ` · ${formatMoney(receipt.fileSize / 1024, 0)} KB` : ''}
                                                    </p>
                                                </div>
                                            ))}
                                        </div>
                                    ) : tx.receiptWaived ? (
                                        <div className="rounded-xl border border-dashed border-border p-3">
                                            <p className="text-sm font-medium text-foreground">Receipt requirement waived</p>
                                            <p className="mt-1 text-xs text-muted-foreground">
                                                By {tx.receiptWaivedByUser?.name || tx.receiptWaivedByUser?.email || 'an admin'}{tx.receiptWaivedAt ? ` · ${new Date(tx.receiptWaivedAt).toLocaleString()}` : ''}
                                            </p>
                                            {tx.receiptWaivedReason && <p className="mt-1 text-xs text-muted-foreground">Reason: {tx.receiptWaivedReason}</p>}
                                        </div>
                                    ) : (
                                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border p-3">
                                            <p className="text-sm text-muted-foreground">{tx.status !== 'APPROVED' ? 'Receipts can be added after approval.' : 'No receipt attached yet.'}</p>
                                            <div className="flex gap-2">
                                                {canUpload && (
                                                    <Button variant="outline" size="sm" className="rounded-full" onClick={() => setReceiptDialog({ open: true, transactionId: tx.id })}>
                                                        <Paperclip className="mr-1.5 h-3.5 w-3.5" />Upload
                                                    </Button>
                                                )}
                                                {canWaive && (
                                                    <Button variant="outline" size="sm" className="rounded-full" onClick={() => setWaiveDialog({ open: true, transactionId: tx.id })}>Waive</Button>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </SheetSection>
                            )}
                        </>
                    );
                })()}
            </RecordSheet>

            <ConfirmDialog
                open={deleteDialog.open}
                onOpenChange={o => setDeleteDialog(p => ({ ...p, open: o }))}
                destructive
                title="Delete this transaction?"
                description="This permanently removes the entry from the ledger and cannot be undone."
                detail={deleteDialog.transaction && (
                    <div>
                        <p className="font-medium">{deleteDialog.transaction.description}</p>
                        <p className="text-muted-foreground text-xs mt-0.5">
                            {deleteDialog.transaction.organisation?.name} · {fmtAmt(deleteDialog.transaction)}
                        </p>
                    </div>
                )}
                confirmLabel="Delete transaction"
                onConfirm={() => deleteDialog.transaction ? performDelete(deleteDialog.transaction.id) : undefined}
            />

            <ConfirmDialog
                open={cancelDialog.open}
                onOpenChange={o => setCancelDialog(p => ({ ...p, open: o }))}
                destructive
                title="Cancel this withdrawal request?"
                description="Managers will no longer see it for approval. It stays on your statement as cancelled."
                detail={cancelDialog.transaction && (
                    <div>
                        <p className="font-medium">{cancelDialog.transaction.description}</p>
                        <p className="text-muted-foreground text-xs mt-0.5">
                            {cancelDialog.transaction.organisation?.name} · {fmtAmt(cancelDialog.transaction)}
                        </p>
                    </div>
                )}
                confirmLabel="Cancel request"
                cancelLabel="Keep request"
                onConfirm={() => cancelDialog.transaction ? performCancel(cancelDialog.transaction.id) : undefined}
            />

            <NewTransactionDialog
                open={newOpen}
                onOpenChange={open => setNewOpen(open)}
                organisationId={deptParam}
                defaultType={newDefaultType}
                isLeader={isLeader}
                onCreated={() => { fetchTransactions(); fetchSummary(); eligibility.refresh(); refreshPendingCounts(); }}
            />

            <EditTransactionDialog open={editDialog.open} transaction={editDialog.transaction} onClose={() => setEditDialog({ open: false, transaction: null })} onSave={() => { toast.success('Entry updated'); fetchTransactions(); fetchSummary(); refreshPendingCounts(); }} isSuperAdmin={isSuperAdmin} userRole={session?.user?.role} />

            {receiptDialog.transactionId && (
                <ReceiptUpload
                    open={receiptDialog.open}
                    transactionId={receiptDialog.transactionId}
                    onClose={() => setReceiptDialog({ open: false, transactionId: null })}
                    onUploaded={uploaded => {
                        const id = receiptDialog.transactionId;
                        setTransactions(p => p.map(t => t.id === id
                            ? { ...t, files: [...(t.files || []), ...uploaded.map(u => ({ ...u, uploadedBy: u.uploader?.id ?? '' }))] }
                            : t));
                        toast.success(uploaded.length > 1 ? `${uploaded.length} receipts uploaded` : 'Receipt uploaded');
                    }}
                />
            )}

            {waiveDialog.transactionId && (
                <WaiveReceiptDialog
                    open={waiveDialog.open}
                    transactionId={waiveDialog.transactionId}
                    onClose={() => setWaiveDialog({ open: false, transactionId: null })}
                    onWaived={result => {
                        setTransactions(p => p.map(t => t.id === waiveDialog.transactionId ? { ...t, ...result } : t));
                        toast.success('Receipt waived');
                    }}
                />
            )}
        </div>
    );
}

export default function TransactionsPage() {
    return (
        <Suspense fallback={<ListSkeleton rows={6} />}>
            <TransactionsPageContent />
        </Suspense>
    );
}
