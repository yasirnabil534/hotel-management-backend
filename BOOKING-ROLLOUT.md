# Booking QR rollout

## Before enabling a hotel

1. Back up the intended database and verify the target environment. Use a MongoDB replica set. Check for legacy active or paused sessions and unresolved room orders. Close those stays through the existing reception workflow after resolving orders, or schedule a supervised cutover for those rooms. There is no automatic reassignment of historical charges.
2. Run `npm ci`, `npx prisma generate` and review `npx prisma db push` for the target database. The new Checkout collection needs the unique index on bookingId, device and requestId before accepting orders. Do not reset the database. Existing rooms and bookings keep their IDs.
3. Set GUEST_WEB_ORIGIN on the backend to the exact guest origin. Set a stable GUEST_QR_SECRET in the server secret store. The fallback is JWT_SECRET. Rotation of the signing key requires reprinting all open booking cards.
4. Release the API, guest web and admin builds together. The guest site needs a fallback to index.html, a same-origin guest API proxy on independent domains and the strict-origin referrer policy. Set EXPO_PUBLIC_API_URL to /guest-api when using the supplied Vercel rules. Update the API destination when changing hosts. Set VITE_GUEST_WEB_URL in admin and EXPO_PUBLIC_GUEST_WEB_URL for the APK scanner to the public guest origin. Keep the APK independent of the web build.
5. For a persistent Socket.IO service, set VITE_ORDER_SOCKET_ORIGIN on guest web to the server origin. Without it, visible order and bill pages poll every five seconds. Access checks also run on protected requests.
6. Test a new booking with two devices before switching reception over. Replace previous room signs. A guest can share a photograph of the QR, so keep the card inside the room and regenerate it if shared outside the stay.

## Checkout index and guest catalog

The Prisma schema declares a unique compound index for checkout retries. To apply only this index on an existing MongoDB database, select the intended database in mongosh and run the following command.

```js
db.Checkout.createIndex(
  { bookingId: 1, device: 1, requestId: 1 },
  { name: "Checkout_bookingId_device_requestId_key", unique: true }
)
db.Checkout.getIndexes()
```

Verify that the index is unique, contains all three fields in that order and has no partial filter or sparse option. If creation reports duplicate keys, stop the rollout and reconcile the affected checkout records with their orders before retrying. Keep the records for review.

Deploy the API before updating guest web. Guest catalog calls use `images=deferred` to keep menu responses small. The guest proxy must forward `/guest-api/guest/media/:kind/:id`, the guest cookie and the stay header. Verify photos appear on both devices and that ordering still works while photos load.

## Reception

Open Bookings and choose the QR icon. Print the card for that booking. Access starts on check-in. Suspend access to temporarily block all devices or regenerate to revoke the old link and disconnect existing browsers. Guests share orders and billing. Each browser has its own cart and can only cancel its own pending or received services.

Use Bill & payments to print an invoice, record the remaining payment, or verify pending transactions. Use Edit booking to update contact information and partial amounts. Resolve each open order before checkout. Checkout checks unresolved orders, pending payments, refunds and the outstanding balance on the server. A cancelled or checked-out booking cannot be reopened. Use a new booking for the next stay.

## Cash payments

Pay now means cash collected by hotel staff. New guest orders never initiate an online payment. No merchant credentials, email or phone number are needed. Payment settings lets management turn Add to room bill on or off.

Each service appears immediately with cash due. Open the order or the booking’s Bill & payments tab and confirm receipt after taking the money. For a mixed cart, confirm each service separately. The system records the staff member and time and posts equal amounts to charges and payments. The outstanding room balance stays unchanged. Use Record balance payment only for the separate room balance.

Cancelling an uncollected service clears its cash due. If the guest already paid, return that service’s amount and choose Confirm cash returned. Outstanding cash collections and refunds block checkout.

Existing online payment notifications, verification and refunds remain available for earlier transactions. Preserve the existing merchant configuration until these are settled.

## Repeatable checks

Run `npm test -- --runInBand` and `npx tsc --noEmit`. For booking, QR, order, cash and room billing checks, set STAY_TEST_URL to a fresh local database such as `mongodb://127.0.0.1:27017/stay_test1?replicaSet=rs0` and run `node -r ts-node/register test/stay.integration.ts --cash-only`. The test creates fixtures and an index and requires an empty User collection. Use a different empty test database for each run. Omitting the flag also runs simulated legacy provider checks.
