import {Settings89} from "@/components/admin/a89/ReadPanels";
import {ProtectedPage} from '@/components/admin/live/ProtectedPage';
import {PERMISSIONS} from '@/lib/admin-api/contracts';
import {SettingsPage} from '@/components/admin/live/SettingsPage';
export const dynamic='force-dynamic';
export default function Page(){return <ProtectedPage permission={PERMISSIONS.settings}><div className="space-y-5"><Settings89 testMakerEnabled={process.env.NODE_ENV === "development" && process.env.ADMIN_A89_TEST_MAKER_ENABLED === "approved-v1"}/><SettingsPage/></div></ProtectedPage>;}
