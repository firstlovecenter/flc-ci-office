import type { Session } from 'next-auth';
import { hasOrganisationAccess } from '@/lib/organisations';
import { canAdministerOrganisation } from '@/lib/roles';

/**
 * Whether the signed-in user may administer this organisation: an admin role,
 * and the organisation within its scope. Both matter, because scope alone is
 * true for a holder's own account.
 */
export async function canAdministerInScope(session: Session, organisationId: string): Promise<boolean> {
    const { role, activeUserRole, organisationId: homeId } = session.user;
    if (!canAdministerOrganisation(role)) return false;
    return hasOrganisationAccess({ role, organisationId: activeUserRole?.organisationId || homeId }, organisationId);
}
