# Ordyx за Shopify — research and design (draft, waits for the owner's approval)

Date: 2026-12-30. Owner: „искам да работи и с Shopify, и те са го направили с такъв уиджет“ (Изпрати БГ); on sale from January.

## What Shopify allows (checked 2026-12-30)
| Topic | Finding | Source |
|---|---|---|
| Inside the checkout (address/shipping step) | Shopify Plus only | shopify.dev/docs/api/checkout-ui-extensions |
| Thank you / Order status pages | apps may add blocks on every plan except Starter | shopify.dev/docs/apps/build/checkout/technologies |
| Picker in a popup before the checkout | technically works on every plan; App Review: a Bulgarian courier app reports a pause on 28 Nov 2026 under rule 1.1.2 for exactly this (developer's own account, no staff reply) | community.shopify.dev/t/40285 |
| COD form that creates the order itself | rejected under 1.1.2 | community.shopify.dev/t/39567 |
| App for many unrelated shops | public app (listed or unlisted), always reviewed | shopify.dev/docs/apps/launch/distribution |
| App for one shop | custom app, no review; one app per client (several shops only inside one Plus organization); install link lives 7 days | shopify.dev/docs/apps/launch/distribution/select-distribution-method |
| Billing | App Store apps must charge through Shopify; custom apps cannot use Shopify billing, so Ordyx's own invoices are fine there | app-store-requirements 1.2 |
| Customer name/phone/address | custom app: granted at once after enabling it in the Dev Dashboard; public app: reviewed. A forum answer says apps made in the merchant's own admin need Grow or higher — ours are made in the Partner account; to be tested on Basic | shopify.dev/docs/apps/launch/protected-customer-data |
| Live courier prices in the checkout | Advanced/Plus, or a yearly plan/paid add-on; not Basic | CarrierService docs |
| Address prefill by link | documented (`checkout[shipping_address][…]`), but reported empty on some first visits | create-cart-permalinks; community 8105 |
| Access tokens | live 1 hour, refresh token 90 days, rotates (mandatory for new apps since 1 Dec 2026) | offline access tokens |
| Webhooks | HMAC-SHA256 base64 of the raw body; 5 s to answer; 8 retries in 4 hours | webhooks/subscribe/https |
| API | Admin GraphQL 2026-10; checked in the schema: fulfillmentCreate, fulfillmentCancel, orderCancel, webhookSubscriptionCreate | admin schema 2026-10 |

## Approaches
A. **Custom app per client, popup before the checkout** — recommended for January: no review, same flow as the competitor, Ordyx bills
   as today. Costs: a separate app is made for each client by hand.
B. **Public app with the popup** — one-click install, but may be paused in review; a pause blocks every sale.
C. **Public app with the picker after the order (Thank you page)** — fits the rules on every plan; the buyer may skip the choice,
   then Ordyx sends its order link, where the point can already be changed. Recommended as the App Store version, after A.
Not chosen: a COD form that creates the order (rejected in review); a picker inside the checkout (Plus only).

## What is built first (A)
1. **Storefront**: a theme app embed. The checkout button (cart page, cart drawer) opens a window with the existing Ordyx picker
   (`OrdyxPicker.mount`, cards). The choice is saved as cart attributes (type, office id, text, city, post code), then the buyer goes to
   Shopify's own checkout with the address prefilled. If prefill fails the order still carries the point. If Ordyx does not load, the
   button works as before: a sale is never blocked. "Buy now" buttons skip the cart: the setup hides them.
2. **Orders in**: signed webhooks (created, updated, cancelled) + a nightly catch-up of the last 3 days + a button „Синхронизирай“.
   Source `shopify`, number `<domain>:sh-<order number>`, Shopify's own id kept in a new column for the calls back.
   Office types take the point from the cart attributes, address types take the address from the checkout; without a choice: `other`.
3. **Money**: item price after discounts, per piece; total as in Shopify; COD when the payment method is a cash-on-delivery one.
   Paid orders carry no COD. An unpaid order with an unrecognised method waits and is shown to the shop, never silently dropped.
4. **Back to Shopify**: waybill → fulfillment with number and tracking link; waybill cancelled → fulfillment cancelled; order
   cancelled in Ordyx → cancelled in Shopify only when unpaid (a paid one needs a refund decided by the shop).
5. **Admin → Интеграции → Shopify**: connect (store address), status, last order, last error, setup steps, disconnect.
   The owner enters each client's app id and secret; both are sealed like courier passwords.

## Limits to tell clients
- The delivery price comes from the shop's own Shopify shipping rates; the popup cannot change it. Simplest: one rate for all choices.
- The phone must be set as required in Shopify's checkout settings.
- Not in the first version: stock sync, App Store listing, Thank you page picker, COD form.

## Needs a real test shop before a client gets it
Prefill on a first visit, customer data on the Basic plan, the theme embed on Dawn and one drawer-cart theme, a full COD and card order.
