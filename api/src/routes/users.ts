import * as Sentry from "@sentry/bun";
import { beeps, cars, emailVerifications, feedbacks, payments, ratings, reports, users } from "../../drizzle/schema";
import { db, writeDB } from "../services/db";
import { count, eq, sql, like, and, or } from "drizzle-orm";
import { z } from "zod";
import { s3 } from "../services/s3";
import { getPaymentsCountv1, syncUserPayments, syncUserPaymentsv2 } from "../services/payments";
import { SendMailOptions } from "nodemailer";
import { email } from "../services/email";
import { sendNotification } from "../services/notifications";
import { pubSub } from "../services/pubsub";
import { inProgressBeep, updateEta } from "../logic/beeps";
import { asyncIteratorObject, ORPCError } from "@orpc/server";
import { activePaymentsInputSchema, adminEditUserInputSchema, editUserInputSchema, listsUsersInputSchema, sendTestEmailInputSchema, syncUserPaymentsInputSchema, userSchema } from "../schemas/users";
import { getActivePayments } from "../logic/payments";
import { adminProcedure, authedProcedure, } from "../middleware/orpc";
import { S3_BUCKET_URL } from "../utilities/constants";
import { getOffsetFromPage, getPagesFromCount, paginationSchema } from "../utilities/pagination";
import { mustHaveBeenInAcceptedBeep } from "../middleware/authorization";
import { sendVerificationEmail } from "../logic/auth";

export const userRouter = {
  me: authedProcedure
    .output(userSchema)
    .handler(({ context }) => {
      return context.user;
    }),
  updates: authedProcedure
    .input(z.uuid().optional())
    .output(asyncIteratorObject(userSchema))
    .handler(async function* ({ context, input, signal }) {
      if (context.user.role === "user" && input && input !== context.user.id) {
        throw new ORPCError( "UNAUTHORIZED", {
          message:
            "You don't have permission to subscrbe to another user's user updates.",
        });
      }

      const userId = input ?? context.user.id;

      console.log("➕ User subscribed", userId);

      if (context.user.id === userId) {
        yield context.user;
      } else {
        const user = await db.query.users.findFirst({
          where: { id: userId },
          columns: { password: false, passwordType: false },
        })

        if (!user) {
          throw new ORPCError('NOT_FOUND');
        }
        yield user;
      }

      const iterator = pubSub.subscribe(`user-${userId}`, { signal });

      if (signal) {
        signal.onabort = () => {
          console.log("➖ User unsubscribed", userId);
        };
      }

      for await (const { user } of iterator) {
        yield user;
      }
    }),
  edit: authedProcedure
    .input(editUserInputSchema)
    .output(userSchema)
    .handler(async ({ context, input }) => {
      const values: Partial<typeof users.$inferInsert> = input;

      if (input.email && input.email !== context.user.email) {
        values.isEmailVerified = false;
        values.isStudent = false;

        await db
          .delete(emailVerifications)
          .where(eq(emailVerifications.user_id, context.user.id));

        const verifyEmailEntry = {
          id: crypto.randomUUID(),
          email: input.email,
          user_id: context.user.id,
          time: new Date(),
        };

        await db.insert(emailVerifications).values(verifyEmailEntry);

        await sendVerificationEmail({
          email: verifyEmailEntry.email,
          token: verifyEmailEntry.id,
          username: context.user.username,
        });
      }

      if (input.isBeeping) {
        if (!context.user.isEmailVerified) {
          throw new ORPCError("UNAUTHORIZED", {
            message: "You must confirm your email to beep.",
          });
        }

        const car = await db.query.cars.findFirst({
          where: { user_id: context.user.id, default: true },
        });

        if (!car) {
          throw new ORPCError("BAD_REQUEST", {
            message: "You must have a default car to beep.",
          });
        }
      }

      if (values.isBeeping === false) {
        const countOfInProgressBeeps = await db.$count(
          beeps,
          and(eq(beeps.beeper_id, context.user.id), inProgressBeep),
        );

        if (countOfInProgressBeeps > 0) {
          throw new ORPCError("BAD_REQUEST", {
            message:
              "You can't stop beeping when you have riders in your queue",
          });
        }
      }

      const dbInstance = 'location' in values ? writeDB : db; 

      await dbInstance.update(users).set(values).where(eq(users.id, context.user.id));

      Object.assign(context.user, values);

      pubSub.publish(`user-${context.user.id}`, { user: context.user });

      if (input.location && context.user.isBeeping) {
        updateEta(context.user.id, input.location);

        pubSub.publish("locations", {
          id: context.user.id,
          location: input.location,
        });
      }

      return context.user;
    }),
  editAdmin: adminProcedure
    .input(adminEditUserInputSchema)
    .handler(async ({ input }) => {
      const existingUser = await db.query.users.findFirst({
        where: { id: input.userId },
        columns: {
          isEmailVerified: true,
          pushToken: true,
          photo: true,
        },
      });

      if (!existingUser) {
        throw new ORPCError("NOT_FOUND");
      }

      if (
        !existingUser.isEmailVerified &&
        input.data.isEmailVerified &&
        existingUser.pushToken
      ) {
        sendNotification({
          to: existingUser.pushToken,
          title: "Account Verified",
          body: "An admin has approved your account.",
        });
      }

      if (
        input.data.photo &&
        existingUser.photo &&
        existingUser.photo !== input.data.photo
      ) {
        // If an admin changes a user's photo URL, delete the old photo from S3
        // to prevent storing unreferenced images.
        await s3.delete(existingUser.photo);
      }

      const [user] = await db
        .update(users)
        .set(input.data)
        .where(eq(users.id, input.userId))
        .returning();

      pubSub.publish(`user-${user.id}`, { user });

      if (user.location && user.isBeeping) {
        const data = {
          id: user.id,
          location: user.location,
        };

        updateEta(input.userId, data.location);

        pubSub.publish("locations", data);
      }

      return user;
    }),
  syncPayments: authedProcedure
    .input(syncUserPaymentsInputSchema)
    .handler(async ({ context, input }) => {
      const userId = input?.userId ?? context.user.id;

      if (context.user.role === "user" && userId !== context.user.id) {
        throw new ORPCError("UNAUTHORIZED", {
          message: "You must be an admin to sync purchases for other users.",
        });
      }

      const v1Count = await getPaymentsCountv1(userId);
      console.log("API v1 purchase count:", v1Count);

      return await syncUserPayments(userId);
    }),
  activePayments: authedProcedure
    .input(activePaymentsInputSchema)
    .handler(async ({ context, input }) => {
      const userId = input?.userId ?? context.user.id;

      if (context.user.role === "user" && userId !== context.user.id) {
        throw new ORPCError("FORBIDDEN", {
          message:
            "You must be an admin to get active payments for other users.",
        });
      }

      return await getActivePayments(userId);
    }),
  updatePicture: authedProcedure
    .input(z.instanceof(File))
    .output(userSchema)
    .handler(async ({ context, input }) => {
      const extention = input.name.substring(
        input.name.lastIndexOf("."),
        input.name.length,
      );

      const filename = context.user.id + "-" + Date.now() + extention;

      const objectKey = "images/" + filename;

      await s3.write(objectKey, input, { acl: "public-read" });

      if (context.user.photo) {
        const key = context.user.photo.split(S3_BUCKET_URL)[1];

        if (key) {
          s3.delete(key);
        } else {
          Sentry.captureMessage(
            "Unable to delete profile photo from S3 due to invalid URL format",
          );
        }
      }

      const newPhotoUrl = S3_BUCKET_URL + objectKey;

      await db
        .update(users)
        .set({ photo: newPhotoUrl })
        .where(eq(users.id, context.user.id));

      context.user.photo = newPhotoUrl;

      pubSub.publish(`user-${context.user.id}`, { user: context.user });

      return context.user;
    }),
  users: adminProcedure
    .input(listsUsersInputSchema)
    .input(paginationSchema)
    .handler(async ({ input }) => {
      const lowercaseQuery = input.query?.toLowerCase();

      const where = and(
        input.isBeeping ? eq(users.isBeeping, true) : undefined,
        input.query
          ? or(
              eq(users.id, input.query),
              like(sql`lower(${users.first})`, `%${lowercaseQuery}%`),
              like(sql`lower(${users.last})`, `%${lowercaseQuery}%`),
              like(sql`lower(${users.email})`, `%${lowercaseQuery}%`),
              like(sql`lower(${users.phone})`, `%${lowercaseQuery}%`),
              like(sql`lower(${users.username})`, `%${lowercaseQuery}%`),
              like(
                sql`lower(${users.first} || ' ' || ${users.last})`,
                `%${lowercaseQuery}%`,
              ),
            )
          : undefined,
      );

      const offset = (input.page - 1) * input.pageSize;

      const [usersData, usersCount] = await Promise.all([
        db
          .select({
            id: users.id,
            first: users.first,
            last: users.last,
            photo: users.photo,
            email: users.email,
            username: users.username,
            isStudent: users.isStudent,
            isEmailVerified: users.isEmailVerified,
            isBeeping: users.isBeeping,
            created: users.created,
            location: users.location,
            queueSize: users.queueSize,
            groupRate: users.groupRate,
            singlesRate: users.singlesRate,
            capacity: users.capacity,
          })
          .from(users)
          .where(where)
          .orderBy(sql`${users.created} desc nulls last`)
          .limit(input.pageSize)
          .offset(offset),
        db.select({ count: count() }).from(users).where(where),
      ]);

      const results = usersCount[0].count;

      return {
        users: usersData,
        page: input.page,
        pages: Math.ceil(results / input.pageSize),
        results,
      };
    }),
  publicUser: authedProcedure
    .input(z.uuid())
    .handler(async ({ input }) => {
      const user = await db.query.users.findFirst({
        where: { id: input },
        columns: {
          id: true,
          first: true,
          last: true,
          photo: true,
          username: true,
          venmo: true,
          cashapp: true,
          singlesRate: true,
          groupRate: true,
          capacity: true,
          isBeeping: true,
          rating: true,
          queueSize: true
        },
      });

      if (!user) {
        throw new ORPCError("NOT_FOUND");
      }

      return user;
    }),
  getUserPrivateDetails: authedProcedure
    .input(z.uuid())
    .use(mustHaveBeenInAcceptedBeep)
    .handler(async ({ input }) => {
      const user = await db.query.users.findFirst({
        where: { id: input },
        columns: {
          phone: true,
        },
      });

      if (!user) {
        throw new ORPCError("NOT_FOUND");
      }

      return user;
    }),
  user: adminProcedure
    .input(z.uuid())
    .handler(async ({ input }) => {
      const user = await db.query.users.findFirst({
        where: { id: input },
        columns: {
          password: false,
          passwordType: false,
          pushToken: false,
        },
      });

      if (!user) {
        throw new ORPCError("NOT_FOUND");
      }

      return user;
    }),
  usersWithBeeps: adminProcedure
    .input(paginationSchema)
    .handler(async ({ input }) => {
      const [data, results] = await Promise.all([
        db
        .select({
          user: {
            id: users.id,
            first: users.first,
            last: users.last,
            photo: users.photo,
          },
          beeps: count(beeps.beeper_id).as("beeps"),
        })
        .from(users)
        .leftJoin(beeps, eq(users.id, beeps.beeper_id))
        .groupBy(users.id)
        .orderBy(sql`beeps desc`)
        .offset(getOffsetFromPage(input.page, input.pageSize))
        .limit(input.pageSize),
        db.$count(users)
      ]);

      return {
        data,
        page: input.page,
        pages: getPagesFromCount(results, input.pageSize),
        pageSize: input.pageSize,
        results,
      };
    }),
  usersWithRides: adminProcedure
    .input(paginationSchema)
    .handler(async ({ input }) => {
      const [data, results] = await Promise.all([
        db
        .select({
          user: {
            id: users.id,
            first: users.first,
            last: users.last,
            photo: users.photo,
          },
          rides: count(beeps.rider_id).as("rides"),
        })
        .from(users)
        .leftJoin(beeps, eq(users.id, beeps.rider_id))
        .groupBy(users.id)
        .orderBy(sql`rides desc`)
        .offset(getOffsetFromPage(input.page, input.pageSize))
        .limit(input.pageSize),
        db.$count(users)
      ]);

      return {
        data,
        results,
        page: input.page,
        pages: getPagesFromCount(results, input.pageSize),
        pageSize: input.pageSize,
      };
    }),
  usersByDomain: adminProcedure.handler(async () => {
    return await db
      .select({
        domain: sql<string>`substring(email from '@(.*)$')`.as("domain"),
        count: count(),
      })
      .from(users)
      .groupBy(sql`domain`)
      .orderBy(sql`count desc`);
  }),
  deleteMyAccount: authedProcedure
    .handler(async ({ context }) => {
      if (context.user.role === "admin") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Admins can't delete their own accounts.",
        });
      }

      await db.delete(users).where(eq(users.id, context.user.id));
    }),
  deleteUser: adminProcedure
    .input(z.uuid())
    .handler(async ({ input }) => {
      await db.delete(users).where(eq(users.id, input));
    }),
  getUsersDefaultCar: authedProcedure
    .input(z.uuid())
    .use(mustHaveBeenInAcceptedBeep)
    .handler(async ({ input }) => {
      const car = await db.query.cars.findFirst({
        where: { user_id: input, default: true },
      });

      if (!car) {
        throw new ORPCError("NOT_FOUND");
      }

      return car;
    }),
  sendTestEmail: adminProcedure
    .input(sendTestEmailInputSchema)
    .handler(async ({ input }) => {
      const user = await db.query.users.findFirst({
        where: { id: input.userId },
        columns: { email: true, username: true, role: true },
      });

      if (!user) {
        throw new ORPCError("NOT_FOUND");
      }

      if (user.role !== "admin") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Can only send test emails to admins.",
        });
      }

      const mailOptions: SendMailOptions = {
        from: "Beep App <banks@ridebeep.app>",
        to: user.email,
        subject: "Beep App Test Email",
        html: `Hey ${user.username}, <br><br>
        This is a test email!<br><br>
        - Beep App Team
        `,
      };

      await email.sendMail(mailOptions);
    }),
  migrateEntitiesToUser: adminProcedure
    .input(z.object({ fromUserId: z.uuid(), toUserId: z.uuid() }))
    .handler(async ({ input }) => {
      const user = await db.query.users.findFirst({
        where: { id: input.fromUserId },
      });

      if (!user) {
        throw new ORPCError("NOT_FOUND", { message: "Original user not found." });
      }

      const toUser = await db.query.users.findFirst({
        where: { id: input.toUserId },
      });

      if (!toUser) {
        throw new ORPCError("NOT_FOUND", { message: "To user not found." });
      }

      await db.update(cars)
        .set({ user_id: input.toUserId })
        .where(eq(cars.user_id, input.fromUserId));

      await db.update(beeps)
        .set({ beeper_id: input.toUserId })
        .where(eq(beeps.beeper_id, input.fromUserId));

      await db.update(beeps)
        .set({ rider_id: input.toUserId })
        .where(eq(beeps.rider_id, input.fromUserId));

      await db.update(ratings)
        .set({ rater_id: input.toUserId })
        .where(eq(ratings.rater_id, input.fromUserId));

      await db.update(ratings)
        .set({ rated_id: input.toUserId })
        .where(eq(ratings.rated_id, input.fromUserId));

      await db.update(reports)
        .set({ reporter_id: input.toUserId })
        .where(eq(reports.reporter_id, input.fromUserId));

      await db.update(reports)
        .set({ reported_id: input.toUserId })
        .where(eq(reports.reported_id, input.fromUserId));
      
      await db.update(feedbacks)
        .set({ user_id: input.toUserId })
        .where(eq(feedbacks.user_id, input.fromUserId));

      await db.update(payments)
        .set({ user_id: input.toUserId })
        .where(eq(payments.user_id, input.fromUserId));
    }),
};
