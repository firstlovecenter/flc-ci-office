'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { Search, Loader2, X, Check } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

export interface GraphPickerMember {
  id: string;
  firstName?: string;
  middleName?: string | null;
  lastName?: string;
  fullName: string;
  title: string | null;
  email: string;
  phone: string | null;
  image: string | null;
  localUserId?: string | null;
}

export interface LocalPickerUser {
  id: string;
  name?: string | null;
  title?: string | null;
  email: string;
  phone?: string | null;
  image?: string | null;
  graphMemberId?: string | null;
}

export type PickerSelection =
  | { type: 'local'; userId: string; label: string; email: string; phone?: string | null; image?: string | null; title?: string | null }
  | { type: 'graph'; member: GraphPickerMember };

interface GraphMemberPickerProps {
  value: PickerSelection | null;
  onChange: (value: PickerSelection | null) => void;
  localUsers?: LocalPickerUser[];
  excludeUserIds?: string[];
  allowNone?: boolean;
  noneLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  graphOnly?: boolean;
}

export default function GraphMemberPicker({
  value,
  onChange,
  localUsers = [],
  excludeUserIds = [],
  allowNone = false,
  noneLabel = 'None',
  placeholder = 'Search by name or email in FLC Directory…',
  disabled = false,
  graphOnly = false,
}: GraphMemberPickerProps) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [graphResults, setGraphResults] = useState<GraphPickerMember[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) {
      setGraphResults([]);
      setSearching(false);
      setSearchError('');
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSearching(true);
      setSearchError('');
      try {
        const res = await fetch(`/api/graph/members?q=${encodeURIComponent(q)}&limit=12`, {
          signal: controller.signal,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(data?.error || 'Could not search FLC Directory');
        }
        setGraphResults(Array.isArray(data) ? data : []);
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        setSearchError(err instanceof Error ? err.message : 'Could not search FLC Directory');
        setGraphResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, open]);

  const excludeSet = useMemo(() => new Set(excludeUserIds), [excludeUserIds]);

  const filteredLocal = useMemo(() => {
    if (graphOnly) return [];
    const q = query.trim().toLowerCase();
    return localUsers
      .filter((u) => !excludeSet.has(u.id))
      .filter((u) => {
        if (!q) return true;
        return [u.name, u.email, u.phone, u.title].some((v) => v?.toLowerCase().includes(q));
      })
      .slice(0, 8);
  }, [graphOnly, localUsers, excludeSet, query]);

  const filteredGraph = useMemo(() => {
    const localEmails = new Set(filteredLocal.map((u) => u.email.toLowerCase()));
    const localIds = new Set(filteredLocal.map((u) => u.id));
    return graphResults.filter((m) => {
      if (m.localUserId && excludeSet.has(m.localUserId)) return false;
      if (!graphOnly && (localEmails.has(m.email.toLowerCase()) || (m.localUserId && localIds.has(m.localUserId)))) {
        return false;
      }
      return true;
    });
  }, [graphResults, filteredLocal, excludeSet, graphOnly]);

  const selectedLabel = value
    ? value.type === 'local'
      ? `${value.title ? `${value.title} ` : ''}${value.label}`
      : `${value.member.title ? `${value.member.title} ` : ''}${value.member.fullName}`
    : '';
  const selectedEmail = value ? (value.type === 'local' ? value.email : value.member.email) : '';
  const selectedPhone = value ? (value.type === 'local' ? value.phone : value.member.phone) : null;
  const selectedImage = value ? (value.type === 'local' ? value.image : value.member.image) : null;

  return (
    <div ref={containerRef} className="relative">
      {value && !open ? (
        <div className="flex items-center gap-3 rounded-xl border border-border bg-background px-3 py-2">
          <Avatar className="size-8 shrink-0 border border-border">
            {selectedImage && <AvatarImage src={selectedImage} alt="" />}
            <AvatarFallback className="text-xs font-semibold">
              {selectedLabel[0]?.toUpperCase() || 'U'}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <p className="truncate text-sm font-medium text-foreground">{selectedLabel}</p>
              {value.type === 'graph' && (
                <Badge variant="outline" className="shrink-0 text-[10px] px-1.5 py-0">
                  FLC Directory
                </Badge>
              )}
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {selectedEmail}{selectedPhone ? ` · ${selectedPhone}` : ''}
            </p>
          </div>
          {!disabled && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setOpen(true)}
                className="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                Change
              </button>
              {allowNone && (
                <button
                  type="button"
                  aria-label="Clear selection"
                  onClick={() => {
                    onChange(null);
                    setQuery('');
                  }}
                  className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            disabled={disabled}
            placeholder={placeholder}
            className="pl-9 pr-9"
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!open) setOpen(true);
            }}
          />
          {searching && (
            <Loader2 className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />
          )}
        </div>
      )}

      {open && !disabled && (
        <div className="mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-border bg-card shadow-lg z-50">
          {allowNone && (
            <button
              type="button"
              onClick={() => {
                onChange(null);
                setQuery('');
                setOpen(false);
              }}
              className={cn(
                'flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-muted/50 border-b border-border/60',
                !value && 'font-medium text-primary',
              )}
            >
              <span>{noneLabel}</span>
              {!value && <Check className="h-4 w-4" />}
            </button>
          )}

          {searchError && (
            <p className="px-3 py-2 text-xs text-destructive border-b border-border/60">
              {searchError}
            </p>
          )}

          {filteredLocal.length > 0 && (
            <div>
              <p className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                In CI Office
              </p>
              {filteredLocal.map((u) => {
                const label = u.name || u.email;
                const isSelected = value?.type === 'local' && value.userId === u.id;
                return (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => {
                      onChange({
                        type: 'local',
                        userId: u.id,
                        label,
                        email: u.email,
                        phone: u.phone,
                        image: u.image,
                        title: u.title,
                      });
                      setQuery('');
                      setOpen(false);
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-muted/50"
                  >
                    <Avatar className="size-8 shrink-0 border border-border">
                      {u.image && <AvatarImage src={u.image} alt="" />}
                      <AvatarFallback className="text-xs font-semibold">
                        {label[0]?.toUpperCase() || 'U'}
                      </AvatarFallback>
                    </Avatar>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {u.title ? `${u.title} ` : ''}{label}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {u.email}{u.phone ? ` · ${u.phone}` : ''}
                      </span>
                    </span>
                    {isSelected && <Check className="h-4 w-4 shrink-0 text-primary" />}
                  </button>
                );
              })}
            </div>
          )}

          {filteredGraph.length > 0 && (
            <div>
              <p className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                FLC Directory
              </p>
              {filteredGraph.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    if (!graphOnly && m.localUserId) {
                      onChange({
                        type: 'local',
                        userId: m.localUserId,
                        label: m.fullName,
                        email: m.email,
                        phone: m.phone,
                        image: m.image,
                        title: m.title,
                      });
                    } else {
                      onChange({ type: 'graph', member: m });
                    }
                    setQuery('');
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-muted/50"
                >
                  <Avatar className="size-8 shrink-0 border border-border">
                    {m.image && <AvatarImage src={m.image} alt="" />}
                    <AvatarFallback className="text-xs font-semibold">
                      {m.fullName[0]?.toUpperCase() || 'U'}
                    </AvatarFallback>
                  </Avatar>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {m.title ? `${m.title} ` : ''}{m.fullName}
                      </span>
                      <Badge variant="outline" className="shrink-0 text-[10px] px-1.5 py-0">
                        {m.localUserId ? 'Added' : 'FLC'}
                      </Badge>
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {m.email}{m.phone ? ` · ${m.phone}` : ''}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}

          {!searching && filteredLocal.length === 0 && filteredGraph.length === 0 && !searchError && (
            <p className="px-3 py-3 text-center text-xs text-muted-foreground">
              {query.trim().length < 2
                ? 'Type at least 2 characters to search the FLC Directory.'
                : 'No matching members with an email address found.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
