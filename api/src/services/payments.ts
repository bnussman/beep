import * as Sentry from "@sentry/bun";
import type { Webhook } from "@banksnussman/revenuecat/webhook";
import { REVENUE_CAT_SECRET, REVENUE_CAT_WEBHOOK_TOKEN } from "../utilities/constants";
import { db } from "./db";
import { productEnum, payments, storeEnum } from "../../drizzle/schema";
import { getActivePayments } from "../logic/payments";
import { subscribers } from "@banksnussman/revenuecat/v1";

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

/**
 * Syncs a user's payments from RevenueCat
 * @returns the user's active payments
 */
export async function syncUserPayments(userId: string) {
  if (!userId) {
    throw new Error("No user id provided when syncing payments.");
  }

  if (!REVENUE_CAT_SECRET) {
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
      Authorization: `Bearer ${REVENUE_CAT_SECRET}`,
    },
  });

  const products = Object.keys(
    data.subscriber.non_subscriptions,
  ) as Product[];

  let attemptedInsertCount = 0;
  let successfulInsertCount = 0;

  const errors = new Map<string, number>();

  for (const product of products) {
    for (const paymentItem of data.subscriber.non_subscriptions[product]) {
      const created = new Date(paymentItem.purchase_date);


      try {
        attemptedInsertCount++;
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
        successfulInsertCount++;
      } catch (error) {
        // console.error("payment might already be stored", error);
        const errorKey = (error as any)?.cause?.code ?? (error as Error).toString();
        errors.set(errorKey, (errors.get(errorKey) || 0) + 1);
      }
    }
  }

  const errorsString = Array.from(errors.entries())
    .map(([error, count]) => `${error}: ${count}`)
    .join(", ");

  console.log(errorsString)

  Sentry.logger.info("Payments synced (v1)", { count: attemptedInsertCount, successful: successfulInsertCount, userId, errors: errorsString });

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
