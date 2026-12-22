/**
 * Contract inventory generated from ADMIN_A6_A7_OPENAPI 0.6.0-a6a7.
 * This is metadata only: it does NOT register or authorize routes.
 * Investor operations remain in their own realm, never the staff BFF.
 */
export const A67_CONTRACT_ROUTE_MATRIX = [
  {
    "method": "GET",
    "path": "/admin/campaigns",
    "operationId": "listCampaigns",
    "successStatus": 200,
    "permission": "campaigns.read",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/campaigns",
    "operationId": "createCampaign",
    "successStatus": 201,
    "permission": "campaigns.draft",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/campaigns/{campaignId}",
    "operationId": "getCampaign",
    "successStatus": 200,
    "permission": "campaigns.read",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "PATCH",
    "path": "/admin/campaigns/{campaignId}",
    "operationId": "updateCampaign",
    "successStatus": 200,
    "permission": "campaigns.draft",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "request version",
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/campaigns/{campaignId}/approval-requests",
    "operationId": "requestCampaignApproval",
    "successStatus": 202,
    "permission": "campaigns.read",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "the campaign version",
    "stepUp": {
      "operation": "governance.request.CAMPAIGN_APPROVE",
      "targetType": "notification_request"
    },
    "approvalAction": "CAMPAIGN_APPROVE"
  },
  {
    "method": "GET",
    "path": "/admin/campaigns/{campaignId}/audience-preview",
    "operationId": "getCampaignAudiencePreview",
    "successStatus": 200,
    "permission": "campaigns.read",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/campaigns/{campaignId}/cancel",
    "operationId": "cancelCampaign",
    "successStatus": 200,
    "permission": "campaigns.publish",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "request version",
    "stepUp": {
      "operation": "campaigns.request.cancel",
      "targetType": "notification_request"
    },
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/campaigns/{campaignId}/publish",
    "operationId": "publishCampaign",
    "successStatus": 200,
    "permission": "campaigns.publish",
    "selfService": false,
    "feature": "CAMPAIGNS",
    "featureGuard": "CampaignsFeatureGuard",
    "flags": [
      "ADMIN_CAMPAIGNS_ENABLED",
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "CampaignsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "campaign version",
    "stepUp": {
      "operation": "campaigns.publish",
      "targetType": "notification_request"
    },
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/finance/account-balances/{accountId}",
    "operationId": "getAccountBalances",
    "successStatus": 200,
    "permission": "finance.read",
    "selfService": false,
    "feature": "FINANCIAL_LEDGER",
    "featureGuard": "FinancialLedgerFeatureGuard",
    "flags": [
      "ADMIN_FINANCIAL_LEDGER_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED",
      "ADMIN_INVESTOR_ACCOUNTS_ENABLED",
      "ADMIN_LEDGER_REFERENCE_DIGEST_KEY",
      "ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "FinancialLedgerFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/finance/trial-balance",
    "operationId": "getTrialBalance",
    "successStatus": 200,
    "permission": "finance.read",
    "selfService": false,
    "feature": "FINANCIAL_LEDGER",
    "featureGuard": "FinancialLedgerFeatureGuard",
    "flags": [
      "ADMIN_FINANCIAL_LEDGER_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED",
      "ADMIN_INVESTOR_ACCOUNTS_ENABLED",
      "ADMIN_LEDGER_REFERENCE_DIGEST_KEY",
      "ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "FinancialLedgerFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/channels",
    "operationId": "getNotificationChannels",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/deliveries",
    "operationId": "listNotificationDeliveries",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/deliveries/{deliveryId}",
    "operationId": "getNotificationDelivery",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/deliveries/{deliveryId}/retry-requests",
    "operationId": "requestNotificationRetry",
    "successStatus": 202,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "the delivery generation",
    "stepUp": {
      "operation": "governance.request.NOTIFICATION_RETRY",
      "targetType": "notification_delivery"
    },
    "approvalAction": "NOTIFICATION_RETRY"
  },
  {
    "method": "GET",
    "path": "/admin/notifications/inbox",
    "operationId": "listStaffInbox",
    "successStatus": 200,
    "permission": "NONE (staff self-service)",
    "selfService": true,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/inbox/unread-count",
    "operationId": "getStaffInboxUnreadCount",
    "successStatus": 200,
    "permission": "NONE (staff self-service)",
    "selfService": true,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/inbox/{messageId}/read",
    "operationId": "markStaffInboxRead",
    "successStatus": 200,
    "permission": "NONE (staff self-service)",
    "selfService": true,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/requests",
    "operationId": "listNotificationRequests",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/requests",
    "operationId": "createNotificationRequest",
    "successStatus": 201,
    "permission": "notifications.compose",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/requests/{requestId}",
    "operationId": "getNotificationRequest",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "PATCH",
    "path": "/admin/notifications/requests/{requestId}",
    "operationId": "updateNotificationRequest",
    "successStatus": 200,
    "permission": "notifications.compose",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "request version",
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/requests/{requestId}/approval-requests",
    "operationId": "requestNotificationSend",
    "successStatus": 202,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "the request version",
    "stepUp": {
      "operation": "governance.request.NOTIFICATION_SEND",
      "targetType": "notification_request"
    },
    "approvalAction": "NOTIFICATION_SEND"
  },
  {
    "method": "GET",
    "path": "/admin/notifications/requests/{requestId}/audience-preview",
    "operationId": "getNotificationAudiencePreview",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/requests/{requestId}/cancel",
    "operationId": "cancelNotificationRequest",
    "successStatus": 200,
    "permission": "notifications.schedule",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "request version",
    "stepUp": {
      "operation": "notifications.request.cancel",
      "targetType": "notification_request"
    },
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/settings",
    "operationId": "getNotificationSettings",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/settings/change-requests",
    "operationId": "requestNotificationSettingsChange",
    "successStatus": 202,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "the settings versionNo (0 = defaults)",
    "stepUp": {
      "operation": "governance.request.NOTIFICATION_SETTINGS_CHANGE",
      "targetType": "notification_settings"
    },
    "approvalAction": "NOTIFICATION_SETTINGS_CHANGE"
  },
  {
    "method": "POST",
    "path": "/admin/notifications/template-versions/{versionId}/approval-requests",
    "operationId": "requestTemplateApproval",
    "successStatus": 202,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": "the TEMPLATE version (template etag)",
    "stepUp": {
      "operation": "governance.request.NOTIFICATION_TEMPLATE_APPROVE",
      "targetType": "notification_template_version"
    },
    "approvalAction": "NOTIFICATION_TEMPLATE_APPROVE"
  },
  {
    "method": "GET",
    "path": "/admin/notifications/templates",
    "operationId": "listNotificationTemplates",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/templates",
    "operationId": "createNotificationTemplate",
    "successStatus": 201,
    "permission": "notifications.templates.manage",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/notifications/templates/{templateId}",
    "operationId": "getNotificationTemplate",
    "successStatus": 200,
    "permission": "notifications.read",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/admin/notifications/templates/{templateId}/versions",
    "operationId": "createNotificationTemplateVersion",
    "successStatus": 201,
    "permission": "notifications.templates.manage",
    "selfService": false,
    "feature": "NOTIFICATIONS",
    "featureGuard": "NotificationsFeatureGuard",
    "flags": [
      "ADMIN_NOTIFICATIONS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "NotificationsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": true,
    "idempotencyKey": true,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/admin/obligations",
    "operationId": "listObligations",
    "successStatus": 200,
    "permission": "maturities.read",
    "selfService": false,
    "feature": "PRODUCTS_INVESTMENTS",
    "featureGuard": "ProductsInvestmentsFeatureGuard",
    "flags": [
      "ADMIN_PRODUCTS_INVESTMENTS_ENABLED",
      "ADMIN_STAFF_GOVERNANCE_ENABLED",
      "ADMIN_INVESTOR_ACCOUNTS_ENABLED"
    ],
    "guards": [
      "AdminServiceAuthGuard",
      "StaffCredentialGuard",
      "AdminCsrfGuard",
      "ProductsInvestmentsFeatureGuard",
      "AdminAuthorizationGuard"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/me/notifications",
    "operationId": "listInvestorNotifications",
    "successStatus": 200,
    "permission": "ROLE INVESTOR (investor access token)",
    "selfService": false,
    "feature": "INVESTOR_INBOX",
    "featureGuard": "InvestorInboxFeatureGuard",
    "flags": [
      "INVESTOR_INBOX_ENABLED"
    ],
    "guards": [
      "InvestorInboxFeatureGuard",
      "InvestorInboxNoStoreGuard",
      "AccessTokenGuard",
      "RolesGuard(INVESTOR)"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "GET",
    "path": "/me/notifications/unread-count",
    "operationId": "getInvestorUnreadCount",
    "successStatus": 200,
    "permission": "ROLE INVESTOR (investor access token)",
    "selfService": false,
    "feature": "INVESTOR_INBOX",
    "featureGuard": "InvestorInboxFeatureGuard",
    "flags": [
      "INVESTOR_INBOX_ENABLED"
    ],
    "guards": [
      "InvestorInboxFeatureGuard",
      "InvestorInboxNoStoreGuard",
      "AccessTokenGuard",
      "RolesGuard(INVESTOR)"
    ],
    "csrf": false,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  },
  {
    "method": "POST",
    "path": "/me/notifications/{messageId}/read",
    "operationId": "markInvestorNotificationRead",
    "successStatus": 200,
    "permission": "ROLE INVESTOR (investor access token)",
    "selfService": false,
    "feature": "INVESTOR_INBOX",
    "featureGuard": "InvestorInboxFeatureGuard",
    "flags": [
      "INVESTOR_INBOX_ENABLED"
    ],
    "guards": [
      "InvestorInboxFeatureGuard",
      "InvestorInboxNoStoreGuard",
      "AccessTokenGuard",
      "RolesGuard(INVESTOR)",
      "CookieMutationGuard",
      "KeyedRateLimitGuard(120/60s per user)"
    ],
    "csrf": true,
    "idempotencyKey": false,
    "ifMatch": null,
    "stepUp": null,
    "approvalAction": null
  }
] as const;
export const A67_ADMIN_CONTRACT_OPERATIONS = A67_CONTRACT_ROUTE_MATRIX.filter(row => row.path.startsWith("/admin/"));
export const A67_INVESTOR_CONTRACT_OPERATIONS = A67_CONTRACT_ROUTE_MATRIX.filter(row => row.path.startsWith("/me/"));
