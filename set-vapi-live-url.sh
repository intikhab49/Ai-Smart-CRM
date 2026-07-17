#!/bin/bash
# One-shot script: Point Vapi agents to the live CRM at crm.example.com
# Run this ONCE after the CRM is live and Caddy is serving HTTPS.

set -e

WEBHOOK_TOKEN="YOUR_VAPI_WEBHOOK_TOKEN"
BASE_URL="https://crm.example.com/api/webhooks/vapi?token=${WEBHOOK_TOKEN}"
VAPI_KEY="YOUR_VAPI_API_KEY"

echo "=== Updating Vapi agents to point to crm.example.com ==="
echo ""

# Maya (Outbound)
echo "Updating Maya (ec7539f7)..."
curl -s -X PATCH "https://api.vapi.ai/assistant/11111111-1111-1111-1111-111111111111" \
  -H "Authorization: Bearer ${VAPI_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"server\":{\"url\":\"${BASE_URL}\",\"timeoutSeconds\":30}}" | head -c 200
echo ""
echo ""

# Alex (Inbound)
echo "Updating Alex (135255a9)..."
curl -s -X PATCH "https://api.vapi.ai/assistant/22222222-2222-2222-2222-222222222222" \
  -H "Authorization: Bearer ${VAPI_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"server\":{\"url\":\"${BASE_URL}\",\"timeoutSeconds\":30}}" | head -c 200
echo ""
echo ""

echo "=== Done! Both agents now point to https://crm.example.com ==="
echo "Verify by calling Maya or Alex - the webhook should land at /api/webhooks/vapi"
