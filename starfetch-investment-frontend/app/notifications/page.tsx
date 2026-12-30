import {RequireIndividualAuth} from "@/components/auth/RequireIndividualAuth";
import {PortalSidebar} from "@/components/portal/PortalSidebar";
import {PortalHeader} from "@/components/portal/PortalHeader";
import {InvestorInbox} from "@/components/portal/InvestorInbox";
export default function Page(){return <RequireIndividualAuth><div className="min-h-screen bg-[#fffef9] text-star-900 lg:flex"><PortalSidebar/><div className="min-w-0 flex-1"><PortalHeader/><main className="mx-auto max-w-[1600px] px-5 py-7 sm:px-8"><InvestorInbox/></main></div></div></RequireIndividualAuth>}
