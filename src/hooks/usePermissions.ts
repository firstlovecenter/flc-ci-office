'use client';

import { useMemo } from 'react';
import { useSession } from 'next-auth/react';
import {
    LEADER_ROLES,
    APPROVER_ROLES,
    computePermissions,
    type Permissions,
} from '@/lib/permissions';

export { LEADER_ROLES, APPROVER_ROLES, computePermissions, type Permissions };

export function usePermissions(): Permissions {
    const { data: session } = useSession();
    const role = session?.user?.role;
    const roles = session?.user?.roles;
    return useMemo(() => computePermissions(role, roles), [role, roles]);
}
