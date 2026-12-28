import {ProtectedPage} from "@/components/admin/live/ProtectedPage";
import {StaffInboxReadView} from "@/components/admin/a7/ReadViews";
export const dynamic="force-dynamic";
/** Self-service: a verified staff session is required; no staff-directory permission. */
export default function Page(){return <ProtectedPage><StaffInboxReadView/></ProtectedPage>}
