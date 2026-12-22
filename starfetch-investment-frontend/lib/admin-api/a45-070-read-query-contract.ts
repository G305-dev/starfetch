/** Query metadata generated from A4/A5 0.7.0. */
export const A45_070_READ_QUERY_CONTRACT = {
  "getReleasePolicy": [],
  "getWhtSchedule": [
    {
      "name": "currency",
      "required": true,
      "schema": {
        "type": "string",
        "pattern": "^[A-Z]{3}$",
        "description": "ISO 4217 code. New A4/A5 records accept NGN only."
      }
    },
    {
      "name": "periodStart",
      "required": true,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "Calendar date YYYY-MM-DD"
      }
    },
    {
      "name": "periodEnd",
      "required": true,
      "schema": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "Calendar date YYYY-MM-DD"
      }
    },
    {
      "name": "whtPolicyCode",
      "required": false,
      "schema": {
        "type": "string",
        "minLength": 3,
        "maxLength": 40
      }
    }
  ],
  "listWhtRemittanceBatches": [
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
      "name": "status",
      "required": false,
      "schema": {
        "type": "string",
        "enum": [
          "DRAFT",
          "AUTHORIZED",
          "POSTED",
          "FAILED",
          "CANCELLED",
          "CORRECTED"
        ]
      }
    },
    {
      "name": "currency",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^[A-Z]{3}$",
        "description": "ISO 4217 code. New A4/A5 records accept NGN only."
      }
    }
  ],
  "getWhtRemittanceBatch": [],
  "getOpeningState": [
    {
      "name": "currency",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^[A-Z]{3}$",
        "description": "ISO 4217 code. New A4/A5 records accept NGN only."
      }
    }
  ],
  "getAccountBalanceContract": [
    {
      "name": "currency",
      "required": false,
      "schema": {
        "type": "string",
        "pattern": "^[A-Z]{3}$",
        "description": "ISO 4217 code. New A4/A5 records accept NGN only."
      }
    }
  ]
} as const;
