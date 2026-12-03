import * as Sentry from "@sentry/bun";
import type { Webhook } from "@banksnussman/revenuecat/webhook";
import { REVENUE_CAT_SECRET_V1, REVENUE_CAT_SECRET_V2, REVENUE_CAT_WEBHOOK_TOKEN } from "../utilities/constants";
import { db } from "./db";
import { productEnum, payments, storeEnum } from "../../drizzle/schema";
import { getActivePayments } from "../logic/payments";
import { subscribers } from "@banksnussman/revenuecat/v1";
import { listPurchases } from "@banksnussman/revenuecat/v2";

type Product = (typeof productEnum.enumValues)[number];
type Store = (typeof storeEnum.enumValues)[number];

export const productPrice: Record<Product, number> = {
  top_of_beeper_list_1_hour: 0.99,
  top_of_beeper_list_2_hours: 1.99,
  top_of_beeper_list_3_hours: 2.99,
};

export const productExpireTimes: Record<Product, number> = {
  top_of_beeper_list_1_hour: 1 * 60 * 60 * 1000,
  top_of_beeper_list_2_hours: 2 * 60 * 60 * 1000,
  top_of_beeper_list_3_hours: 3 * 60 * 60 * 1000,
};

const productIdToProductSlug: Record<string, Product> = {
  "prod44973ec22c": "top_of_beeper_list_1_hour",
  'prod2b730f7c44': "top_of_beeper_list_2_hours",
  'prodaaf983f76b': 'top_of_beeper_list_3_hours'
};

/**
 * Syncs a user's payments from RevenueCat
 * @returns the user's active payments
 */
export async function syncUserPayments(userId: string) {
  if (!userId) {
    throw new Error("No user id provided when syncing payments.");
  }

  if (!REVENUE_CAT_SECRET_V1) {
    throw new Error("No REVENUE_CAT_SECRET in env.");
  }

  const { data } = await subscribers({
    method: "GET",
    path: {
      app_user_id: userId,
    },
    throwOnError: true,
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${REVENUE_CAT_SECRET_V1}`,
    },
  });

  const products = Object.keys(
    data.subscriber.non_subscriptions,
  ) as Product[];

  for (const product of products) {
    for (const paymentItem of data.subscriber.non_subscriptions[product]) {
      const created = new Date(paymentItem.purchase_date);

      try {
        await db.insert(payments).values({
          id: paymentItem.id,
          user_id: userId,
          store: paymentItem.store as Store,
          storeId: paymentItem.store_transaction_id,
          price: String(productPrice[product]),
          productId: product,
          created,
          expires: new Date(created.getTime() + productExpireTimes[product]),
        });
      } catch (error) {
        console.error("payment might already be stored", error);
      }
    }
  }

  return await getActivePayments(userId);
}

export async function getPaymentsCountv1(userId: string) {
  if (!userId) {
    throw new Error("No user id provided when syncing payments.");
  }

  if (!REVENUE_CAT_SECRET_V1) {
    throw new Error("No REVENUE_CAT_SECRET in env.");
  }

  const { data } = await subscribers({
    method: "GET",
    path: {
      app_user_id: userId,
    },
    throwOnError: true,
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${REVENUE_CAT_SECRET_V1}`,
    },
  });

  const products = Object.values(
    data.subscriber.non_subscriptions,
  ).flatMap((item) => item);

  const map = new Map<string, any>();

  for (const product of products) {
    map.set(product.id, product);
  }

  return map.size;
}

/**
 * Fetches a single page of a customer's purchases from the RevenueCat v2 API
 */
async function listPurchasesPage(customerId: string, startingAfter: string | null) {
  const { data } = await listPurchases({
    path: {
      customer_id: customerId,
      project_id: 'projd7da55a3',
    },
    query: startingAfter ? { starting_after: startingAfter } : {},
    throwOnError: true,
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${REVENUE_CAT_SECRET_V2}`,
    },
  });

  return data;
}

/**
 * Given a URL like `/v2/projects/proj1ab2c3d4/customers/19b8de26-77c1-49f1-aa18-019a391603e2/purchases?starting_after=purc1a2b3c4d5e`,
 * this function will return the value of the starting_after query parameter (`purc1a2b3c4d5e` in this case).
 */
function getNextPageFromUrl(url: string | null): string | null {
  if (!url) {
    return null;
  }

  const parsedUrl = new URL(url, "https://api.revenuecat.com");

  return parsedUrl.searchParams.get("starting_after");
}

/**
 * Syncs a user's payments from RevenueCat
 * @returns the user's active payments
 */
export async function syncUserPaymentsv2(userId: string) {
  if (!userId) {
    throw new Error("No user id provided when syncing payments.");
  }

  if (!REVENUE_CAT_SECRET_V2) {
    throw new Error("No REVENUE_CAT_SECRET in env.");
  }

  let nextPage: string | null = null;

  const map = new Map<string, any>();

  do {
    const data = await listPurchasesPage(userId, nextPage);

    nextPage = getNextPageFromUrl(data.next_page);

    for (const purchase of data.items) {
      map.set(purchase.id, purchase);
      const productSlug = productIdToProductSlug[purchase.product_id];
      const created = new Date(purchase.purchased_at);

      // try {
      //   await db.insert(payments).values({
      //     id: purchase.id,
      //     user_id: userId,
      //     store: purchase.store as Store,
      //     storeId: purchase.store_purchase_identifier,
      //     price: String(productPrice[productSlug]),
      //     productId: productSlug,
      //     created,
      //     expires: new Date(created.getTime() + productExpireTimes[productSlug]),
      //   });
      // } catch (error) {
      //   console.error("payment might already be stored", error);
      // }
    }
  } while (nextPage);

  console.log("API v2 purchase count:", map.size);


  return await getActivePayments(userId);
}

/**
 * A webhook RevenueCat uses to let us know a payment was made.
 */
export async function handlePaymentWebook(request: Request) {
  const data: Webhook = await request.json();

  if (
    request.headers.get("Authorization") !==
    `Bearer ${REVENUE_CAT_WEBHOOK_TOKEN}`
  ) {
    return new Response("Unable to auth webhook call", { status: 401 });
  }

  try {
    await syncUserPayments(data.event.app_user_id);
  } catch (error) {
    Sentry.captureException(error);
    return new Response("Internal Server Error", { status: 500 });
  }

  return new Response("Success");
}
