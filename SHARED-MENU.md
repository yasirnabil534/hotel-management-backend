# Shared food menus

## Deployment and pilot

1. Back up the target database. Deploy the backend with the updated Prisma client (`npx prisma generate`, then `npm run build`). MongoDB must support transactions, including a replica set for local development. No SQL migration or database reset is needed.
2. Deploy the web admin and update the guest app. Catalog routes now require the existing bearer token. Hotel managers and admins can edit menus. Guests can read their hotel's menu.
3. In **Services > Service List**, open the hotel's food service. Choose **Preview setup**. Confirm the main category and product counts and review each group of old child names. If two similar names mean different things, cancel and rename them before previewing again.
4. Choose **Enable shared menu** for that service. This is a one-way conversion in the UI. Setup rechecks the preview revision and converts records in one transaction. If the preview is stale or the operation times out, refresh and inspect the service before retrying. A converted service can safely receive the enable request again.
5. Use **Create Category** for main categories or shared subcategories. **Create Product** and **Edit Product** allow multiple selections and inline creation. Check the number of affected dishes before renaming a shared entry. Remove assignments from dishes before deleting a category.
6. Verify the pilot with a room login. Select Spicy across the menu, narrow to a main category, add a second filter, clear filters with text still present and place a test order. Compare latency, empty results and add-to-cart behavior with the previous menu before enabling other hotels.

## Data and compatibility

- The service ID is the assigned SystemService ID used by the category and product forms. The preview rejects inconsistent hotel, service, category and parent links. Resolve these records before activation.
- The migration keeps original child rows as hidden LEGACY aliases. Each retains its old parentId and points to the shared entry through sharedId. Old child queries resolve to both constraints. Old child product creation resolves to a main category and a shared selection. Products originally assigned directly to a main category stay there.
- MAIN and SUB use the existing Category collection. SUB names are unique per hotel and service through serialized catalog writes with whitespace normalization and case folding. Reuse a duplicate on creation. A conflicting rename returns 409. Use the API for writes.
- GET /categories accepts serviceId, kind and usage=true. GET /products accepts serviceId, optional categoryId, search, comma-separated subcategoryIds, page and limit. Words can match different fields of a dish. Each selected ID must match. An omitted subcategoryIds field on update preserves existing selections. An empty array clears them.
- A setup failure leaves the previous catalog intact. For a UI rollback retain the compatible backend. Restoring the old data model requires the pre-conversion backup and reconciliation of later writes. Do not just flip sharedMenu.

## Integration test

Run `npm run test:menu` with MENU_TEST_URL set to a fresh disposable local replica set, for example `mongodb://127.0.0.1:27017/menu_test?replicaSet=rs0`. The test creates fixtures, requires an empty User collection and leaves those fixtures in the test database. It uses Fastify injection and a local test signing secret. It never uses the application database URL as a fallback.
