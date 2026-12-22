/** Temporary browser-harness entry; never routed by the application. */
import * as React from 'react';
import {createRoot} from 'react-dom/client';
import {Support89} from '../../components/admin/a89/ReadPanels';
import {ViewerPermissionsProvider} from '../../components/admin/live/ViewerPermissions';
const permissions=new URL(location.href).searchParams.has('noPermission')?['support.read']:['support.read','support.respond'];
createRoot(document.getElementById('root')!).render(<ViewerPermissionsProvider staffId="00000000-0000-4000-8000-000000000101" permissions={permissions}><Support89 testWritesEnabled/></ViewerPermissionsProvider>);
