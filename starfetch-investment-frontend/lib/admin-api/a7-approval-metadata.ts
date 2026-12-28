/** Closed A7 maker vocabulary and permissions from 0.6.0-a6a7. */
export const A7_APPROVAL_POLICIES={
 NOTIFICATION_TEMPLATE_APPROVE:{operation:"requestTemplateApproval",read:"getNotificationTemplate",targetType:"notification_template_version",actionKey:"requestApproval",maker:"notifications.templates.manage",checker:"notifications.approve",versionField:"version",feature:"NOTIFICATIONS"},
 NOTIFICATION_SEND:{operation:"requestNotificationSend",read:"getNotificationRequest",targetType:"notification_request",actionKey:"submit",maker:"notifications.compose",checker:"notifications.approve",versionField:"version",feature:"NOTIFICATIONS"},
 NOTIFICATION_RETRY:{operation:"requestNotificationRetry",read:"getNotificationDelivery",targetType:"notification_delivery",actionKey:"requestRetry",maker:"notifications.retry.request",checker:"notifications.approve",versionField:"generation",feature:"NOTIFICATIONS"},
 NOTIFICATION_SETTINGS_CHANGE:{operation:"requestNotificationSettingsChange",read:"getNotificationSettings",targetType:"notification_settings",actionKey:"requestChange",maker:"notifications.settings.manage",checker:"settings.change.approve",versionField:"versionNo",feature:"NOTIFICATIONS"},
 CAMPAIGN_APPROVE:{operation:"requestCampaignApproval",read:"getCampaign",targetType:"notification_request",actionKey:"submit",maker:"campaigns.draft",checker:"campaigns.approve",versionField:"version",feature:"CAMPAIGNS"},
} as const;
export type A7ApprovalAction=keyof typeof A7_APPROVAL_POLICIES;
export function isA7ApprovalAction(x:unknown):x is A7ApprovalAction{return typeof x==="string"&&Object.hasOwn(A7_APPROVAL_POLICIES,x)}
