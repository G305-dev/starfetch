/** Query parameter metadata generated from A6/A7 OpenAPI 0.6.0. */
export const A67_QUERY_CONTRACT = {
  "getTrialBalance": [
    {
      "name": "currency",
      "required": true,
      "schema": {
        "type": "string",
        "enum": [
          "NGN"
        ]
      }
    },
    {
      "name": "asOf",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "UTC calendar date YYYY-MM-DD"
      }
    },
    {
      "name": "dateFrom",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "UTC calendar date YYYY-MM-DD"
      }
    },
    {
      "name": "dateTo",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "UTC calendar date YYYY-MM-DD"
      }
    }
  ],
  "getAccountBalances": [
    {
      "name": "currency",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "NGN"
        ]
      }
    }
  ],
  "listObligations": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 25
      }
    },
    {
      "name": "kind",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "MATURITY",
          "INTEREST_PAYMENT"
        ]
      }
    },
    {
      "name": "dueState",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "UPCOMING",
          "DUE",
          "OVERDUE",
          "SETTLED",
          "REDEEMED",
          "ROLLED_OVER",
          "NOT_PAYABLE"
        ]
      }
    },
    {
      "name": "currency",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^[A-Z]{3}$"
      }
    },
    {
      "name": "accountId",
      "required": false,
      "schema": {
        "type": "string",
        "format": "uuid"
      }
    },
    {
      "name": "dueFrom",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "UTC calendar date YYYY-MM-DD"
      }
    },
    {
      "name": "dueTo",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "UTC calendar date YYYY-MM-DD"
      }
    }
  ],
  "getNotificationChannels": [],
  "listNotificationTemplates": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100000,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 25
      }
    },
    {
      "name": "category",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "TRANSACTIONAL",
          "SECURITY",
          "INTERNAL",
          "MARKETING"
        ]
      }
    },
    {
      "name": "audience",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "INVESTOR",
          "STAFF"
        ]
      }
    },
    {
      "name": "status",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "ACTIVE",
          "RETIRED"
        ]
      }
    }
  ],
  "createNotificationTemplate": [],
  "getNotificationTemplate": [],
  "createNotificationTemplateVersion": [],
  "requestTemplateApproval": [],
  "listNotificationRequests": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100000,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 25
      }
    },
    {
      "name": "status",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "DRAFT",
          "APPROVED",
          "SCHEDULED",
          "DISPATCHING",
          "COMPLETED",
          "CANCELLED"
        ]
      }
    }
  ],
  "createNotificationRequest": [],
  "getNotificationRequest": [],
  "updateNotificationRequest": [],
  "getNotificationAudiencePreview": [],
  "requestNotificationSend": [],
  "cancelNotificationRequest": [],
  "listNotificationDeliveries": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100000,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 25
      }
    },
    {
      "name": "status",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "QUEUED",
          "SENDING",
          "ACCEPTED",
          "DELIVERED",
          "READ",
          "RETRYING",
          "FAILED",
          "SUPPRESSED",
          "CANCELLED",
          "UNCERTAIN"
        ]
      }
    },
    {
      "name": "channel",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "IN_APP",
          "EMAIL"
        ]
      }
    },
    {
      "name": "requestId",
      "required": false,
      "schema": {
        "type": "string",
        "format": "uuid"
      }
    }
  ],
  "getNotificationDelivery": [],
  "requestNotificationRetry": [],
  "getNotificationSettings": [],
  "requestNotificationSettingsChange": [],
  "listStaffInbox": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100000,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 50,
        "default": 25
      }
    },
    {
      "name": "unreadOnly",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "true",
          "false"
        ]
      }
    }
  ],
  "getStaffInboxUnreadCount": [],
  "markStaffInboxRead": [],
  "listCampaigns": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100000,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 25
      }
    },
    {
      "name": "status",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "DRAFT",
          "APPROVED",
          "SCHEDULED",
          "DISPATCHING",
          "COMPLETED",
          "CANCELLED"
        ]
      }
    }
  ],
  "createCampaign": [],
  "getCampaign": [],
  "updateCampaign": [],
  "getCampaignAudiencePreview": [],
  "requestCampaignApproval": [],
  "publishCampaign": [],
  "cancelCampaign": [],
  "listInvestorNotifications": [
    {
      "name": "page",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 100000,
        "default": 1
      }
    },
    {
      "name": "pageSize",
      "required": false,
      "schema": {
        "type": "integer",
        "minimum": 1,
        "maximum": 50,
        "default": 25
      }
    },
    {
      "name": "unreadOnly",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "true",
          "false"
        ]
      }
    }
  ],
  "getInvestorUnreadCount": [],
  "markInvestorNotificationRead": []
} as const;
