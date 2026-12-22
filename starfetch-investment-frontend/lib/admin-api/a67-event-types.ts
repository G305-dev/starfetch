/** Event types are the contract's template response enum, not a delivery capability. */
import type {A67_060_SCHEMAS} from "./a67-contract-060-schema";
export type NotificationEventType = NonNullable<(typeof A67_060_SCHEMAS.NotificationTemplateDetail.properties.eventType.enum)[number]>;
